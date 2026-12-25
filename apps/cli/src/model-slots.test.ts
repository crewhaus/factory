/**
 * 0.6.0 §8.2 — `enumerateModelSlots`. The point of the shared walk is that
 * every surface sees the SAME slots, so the tests assert what the three old
 * hand-rolled lists each missed: pool candidates, tiers, fallback chains, the
 * classifier, the strategy model slots and per-step / per-node / per-role
 * models.
 */
import { describe, expect, test } from "bun:test";
import { lower } from "@crewhaus/compiler";
import {
  JUSTIFICATION_JUDGE_DEFAULT_MODEL,
  auxModelsFor,
  dataPathManifest,
  enumerateModelSlots,
  federationDisplayForm,
  modelDataPath,
  primarySlot,
} from "@crewhaus/ir/slots";
import { OPENAI_COMPAT_HOSTS, modelEndpointOf } from "@crewhaus/model-router";
import { parseSpec } from "@crewhaus/spec";
import { humanOwnedReason } from "@crewhaus/spec-patch";
import { auditModelSlots, formatModelsExplain } from "./models-cli";

function walk(yaml: string) {
  return enumerateModelSlots(lower(parseSpec(yaml)));
}

const POOLED = `
name: pooled
target: cli
models:
  fast:
    model: claude-haiku-4-5
    tags: [cheap]
    max_tokens: 4096
    requires: { tool_use: true }
  strong:
    model: claude-opus-5
    tags: [strong]
agent:
  model: $fast
  instructions: hi
  model_pool:
    candidates:
      - { model: $fast,   tags: [cheap] }
      - { model: $strong, tags: [strong] }
    policy: heuristic
compaction:
  model: claude-haiku-4-5
`;

describe("enumerateModelSlots", () => {
  test("walks the primary, every pool candidate and the aux blocks", () => {
    const slots = walk(POOLED);
    const labels = slots.map((s) => s.label);
    expect(labels).toContain("agent.model");
    expect(labels).toContain("agent.model_pool.candidates[0]");
    expect(labels).toContain("agent.model_pool.candidates[1]");
    expect(labels).toContain("compaction.model");
  });

  test("carries the resolved profile and its `requires` onto the slot", () => {
    const primary = primarySlot(walk(POOLED));
    expect(primary?.model).toBe("claude-haiku-4-5");
    expect(primary?.profile).toBe("fast");
    expect(primary?.requires).toEqual({ tool_use: true });
    expect(primary?.maxTokens).toBe(4096);
  });

  test("roster membership enumerates but is NOT swappable — the roster is human-owned", () => {
    const slots = walk(POOLED);
    for (const s of slots) {
      if (s.kind === "candidate" || s.kind === "tier" || s.kind === "fallback") {
        expect(s.swappable).toBe(false);
        expect(s.path).toBeUndefined();
      }
    }
    expect(primarySlot(slots)?.swappable).toBe(true);
    expect(slots.find((s) => s.label === "compaction.model")?.swappable).toBe(true);
  });

  test("tiers and per-profile fallback chains are visible (the old lists saw neither)", () => {
    const slots = walk(`
name: tiered
target: cli
models:
  fast:
    model: claude-haiku-4-5
    fallbacks: [claude-sonnet-4-5]
agent:
  model: claude-opus-5
  instructions: hi
  model_tiers: { fast: claude-haiku-4-5, default: claude-opus-5 }
`);
    const labels = slots.map((s) => s.label);
    expect(labels).toContain("agent.model_tiers.fast");
    expect(labels).toContain("agent.model_tiers.default");
  });

  test("a workflow's per-step models each get their own slot and patch path", () => {
    const slots = walk(`
name: wf
target: workflow
model: claude-opus-5
steps:
  - { name: a, instructions: one }
  - { name: b, model: claude-haiku-4-5, instructions: two }
`);
    const b = slots.find((s) => s.label === "steps[1].model");
    expect(b?.model).toBe("claude-haiku-4-5");
    expect(b?.path).toEqual(["steps", "1", "model"]);
    expect(b?.swappable).toBe(true);
  });

  test("auxModelsFor gives `doctor --models` its {slot, model} list minus the primary", () => {
    const aux = auxModelsFor(walk(POOLED));
    expect(aux.some((a) => a.slot === "agent.model")).toBe(false);
    expect(aux).toContainEqual({ slot: "compaction.model", model: "claude-haiku-4-5" });
    expect(aux.some((a) => a.slot === "agent.model_pool.candidates[1]")).toBe(true);
  });

  test("a bare single-model spec walks to exactly one slot", () => {
    const slots = walk(`
name: bare
target: cli
agent:
  model: claude-opus-5
  instructions: hi
`);
    expect(slots.map((s) => s.label)).toEqual(["agent.model"]);
    expect(slots[0]?.profile).toBeUndefined();
  });
});

/**
 * §9.3 / §10.3 — what a downshift search is allowed to see. `swappable` is
 * the ONLY gate `model right-size` reads, so a slot the plan classifies as
 * human-owned must never carry it: an automated cost-minimising loop with
 * `--write` would otherwise rewrite the judge that measures it.
 */
describe("swappable never covers a human-owned identity slot", () => {
  const JUDGED = `
name: judged
target: cli
agent:
  model: claude-opus-5
  instructions: hi
evaluation:
  grader: { type: llm_judge, criteria: is it good?, model: claude-opus-5 }
  threshold: 0.7
security:
  justification:
    judge: claude
    model: claude-opus-5
`;

  test("the judge slots enumerate, with their patch path, but are NOT swappable", () => {
    const slots = walk(JUDGED);
    const grader = slots.find((s) => s.label === "evaluation.grader.model");
    expect(grader?.kind).toBe("judge");
    expect(grader?.path).toEqual(["evaluation", "grader", "model"]);
    expect(grader?.swappable).toBe(false);
    const justification = slots.find((s) => s.label === "security.justification.model");
    expect(justification?.swappable).toBe(false);
  });

  // 0.8.0 §6.2 — the provability gate's paraphrase-waiver judge
  // (`IrProvability.judge.model`) is an instrument the gate is measured by:
  // listed beside the watchme judge, with its profile provenance, never
  // offered to a downshift search.
  const PROVABLE = `
name: provable
target: cli
models:
  cheap:
    model: claude-haiku-4-5
    max_tokens: 1024
agent:
  model: claude-opus-5
  instructions: cite everything
tools: [WebFetch]
provability:
  level: grounded
  judge:
    model: $cheap
`;

  test("provability.judge.model enumerates as a judge slot, with its profile, and is NOT swappable", () => {
    const slots = walk(PROVABLE);
    const judge = slots.find((s) => s.label === "provability.judge.model");
    expect(judge).toMatchObject({
      model: "claude-haiku-4-5",
      kind: "judge",
      path: ["provability", "judge", "model"],
      profile: "cheap",
      maxTokens: 1024,
      swappable: false,
    });
    expect(auxModelsFor(slots)).toContainEqual({
      slot: "provability.judge.model",
      model: "claude-haiku-4-5",
    });
  });

  test("a provability block with no judge adds no slot (zero model spend, nothing to list)", () => {
    const slots = walk(PROVABLE.replace("  judge:\n    model: $cheap\n", ""));
    expect(slots.some((s) => s.label.startsWith("provability."))).toBe(false);
  });

  test("no judge-kind slot of any shape is swappable", () => {
    for (const yaml of [JUDGED, POOLED, PROVABLE]) {
      for (const s of walk(yaml)) {
        if (s.kind === "judge") expect(s.swappable).toBe(false);
      }
    }
  });

  test("the crew router's model enumerates but is not swappable (§10.3)", () => {
    const slots = walk(`
name: crew
target: crew
model: claude-opus-5
entry: writer
roles:
  writer: { instructions: write }
  editor: { instructions: edit, model: claude-haiku-4-5 }
routing: { kind: llm, model: claude-opus-5 }
`);
    const routing = slots.find((s) => s.label === "routing.model");
    expect(routing?.model).toBe("claude-opus-5");
    expect(routing?.swappable).toBe(false);
  });

  test("every swappable path is one the repo does not call judge identity", () => {
    for (const yaml of [JUDGED, POOLED]) {
      for (const s of walk(yaml)) {
        if (!s.swappable || s.path === undefined) continue;
        expect(humanOwnedReason(s.path)).not.toBe("judge identity");
      }
    }
  });
});

/**
 * The slots a harness calls that are not written as a slot of their own: the
 * shadow arm, the profiles a sub-agent's Task call may pick, a remote peer,
 * and the model a judge runs on when the spec names none.
 */
describe("the walk lists every model the harness calls", () => {
  test("the shadow arm of a pool is a candidate slot, with its profile", () => {
    const slots = walk(`
name: shadowed
target: cli
models:
  strong:
    model: claude-opus-4-8
agent:
  model: claude-haiku-4-5
  instructions: hi
  model_pool:
    candidates:
      - { model: claude-haiku-4-5, tags: [cheap] }
      - { model: claude-sonnet-4-6, tags: [strong] }
    strategy:
      shadow: { candidate: $strong, sample_rate: 0.2 }
`);
    const shadow = slots.find((s) => s.label === "agent.model_pool.strategy.shadow.candidate");
    expect(shadow).toMatchObject({
      model: "claude-opus-4-8",
      kind: "candidate",
      profile: "strong",
      swappable: false,
    });
    expect(shadow?.path).toBeUndefined();
  });

  test("each profile a sub-agent's Task call may pick is a candidate slot, with its fallbacks", () => {
    const slots = walk(`
name: options
target: cli
models:
  fast:
    model: claude-haiku-4-5
    fallbacks: [claude-sonnet-4-6]
  strong:
    model: claude-opus-4-8
agent:
  model: claude-sonnet-4-6
  instructions: hi
  sub_agents:
    helper:
      description: helps
      instructions: help
      allowed_profiles: [$fast, $strong]
`);
    const options = slots.filter((s) => s.label.startsWith("sub_agents.helper.allowed_profiles"));
    expect(options.map((s) => [s.label, s.model, s.kind, s.profile ?? null])).toEqual([
      ["sub_agents.helper.allowed_profiles[0]", "claude-haiku-4-5", "candidate", "fast"],
      [
        "sub_agents.helper.allowed_profiles[0].model_fallbacks[0]",
        "claude-sonnet-4-6",
        "fallback",
        null,
      ],
      ["sub_agents.helper.allowed_profiles[1]", "claude-opus-4-8", "candidate", "strong"],
    ]);
    for (const s of options) expect(s.swappable).toBe(false);
  });

  test("a federated sub-agent is a federation slot naming its peer; a model it declares keeps its own row", () => {
    const slots = walk(`
name: federated
target: cli
agent:
  model: claude-sonnet-4-6
  instructions: hi
  sub_agents:
    peer:
      description: a remote peer
      instructions: delegate
      federation:
        url: https://peer.example.com
    both:
      description: remote, with a model
      instructions: delegate
      model: claude-haiku-4-5
      federation:
        url: https://other.example.com
`);
    // Sub-agents lower in name order.
    expect(slots.filter((s) => s.kind === "federation")).toEqual([
      {
        label: "sub_agents.both.federation.url",
        model: "https://other.example.com",
        kind: "federation",
        swappable: false,
      },
      {
        label: "sub_agents.peer.federation.url",
        model: "https://peer.example.com",
        kind: "federation",
        swappable: false,
      },
    ]);
    expect(slots.find((s) => s.label === "sub_agents.both.model")).toMatchObject({
      model: "claude-haiku-4-5",
      kind: "sub-agent",
    });
    // A peer's URL is not a model: `doctor --models` never checks it.
    expect(auxModelsFor(slots).some((a) => a.model.startsWith("https://"))).toBe(false);
    expect(auxModelsFor(slots).map((a) => a.slot)).toContain("sub_agents.both.model");
  });

  test("a crew role's sub-agents are walked the same way, under the role's label", () => {
    const slots = walk(`
name: crewed
target: crew
model: claude-opus-5
entry: writer
models:
  fast:
    model: claude-haiku-4-5
roles:
  writer:
    instructions: write
    sub_agents:
      peer:
        description: a remote peer
        instructions: delegate
        federation:
          url: https://peer.example.com
      helper:
        description: helps
        instructions: help
        allowed_profiles: [$fast]
`);
    expect(slots.find((s) => s.kind === "federation")?.label).toBe(
      "roles[0].sub_agents.peer.federation.url",
    );
    expect(
      slots.find((s) => s.label === "roles[0].sub_agents.helper.allowed_profiles[0]"),
    ).toMatchObject({ model: "claude-haiku-4-5", kind: "candidate", profile: "fast" });
  });

  test("a sub-agent with no model of its own still lists the pool it routes over", () => {
    const slots = walk(`
name: pooled-helper
target: cli
agent:
  model: claude-sonnet-4-6
  instructions: hi
  sub_agents:
    helper:
      description: helps
      instructions: help
      model_pool:
        candidates:
          - { model: claude-haiku-4-5, tags: [cheap] }
          - { model: claude-opus-4-8, tags: [strong] }
`);
    const helper = slots.filter((s) => s.label.startsWith("sub_agents.helper"));
    expect(helper.map((s) => [s.label, s.model, s.kind])).toEqual([
      ["sub_agents.helper.model_pool.candidates[0]", "claude-haiku-4-5", "candidate"],
      ["sub_agents.helper.model_pool.candidates[1]", "claude-opus-4-8", "candidate"],
    ]);
  });

  test("a model-backed justification judge with no model lists the model it runs on", () => {
    const judged = walk(`
name: gated
target: cli
agent:
  model: claude-opus-5
  instructions: hi
security:
  justification: { judge: claude }
`);
    expect(judged.find((s) => s.label === "security.justification.model")).toEqual({
      label: "security.justification.model",
      model: JUSTIFICATION_JUDGE_DEFAULT_MODEL,
      kind: "judge",
      path: ["security", "justification", "model"],
      swappable: false,
    });
    // The rule-based judge calls no model, so it adds no slot.
    const ruled = walk(`
name: gated
target: cli
agent:
  model: claude-opus-5
  instructions: hi
security:
  justification: { judge: rule-based }
`);
    expect(ruled.some((s) => s.label === "security.justification.model")).toBe(false);
  });
});

describe("a federated peer's address and the data path", () => {
  const PEER = ["https://", "u", ":", "p", "@peer.example/a2a?t=x#h"].join("");
  const SPEC = `
name: federated
target: cli
agent:
  model: claude-sonnet-4-6
  instructions: hi
  sub_agents:
    peer:
      description: a remote peer
      instructions: delegate
      federation:
        url: ${PEER}
`;

  test("a peer's address is shown without credentials, query or fragment", () => {
    const slots = walk(SPEC);
    expect(slots.find((s) => s.kind === "federation")?.model).toBe("https://peer.example/a2a");
    const explain = formatModelsExplain(lower(parseSpec(SPEC)), slots);
    expect(explain).not.toContain("u:p@");
    expect(explain).not.toContain("t=x");
    const audit = JSON.stringify(auditModelSlots(slots));
    expect(audit).not.toContain("u:p@");
    expect(audit).not.toContain("peer.example");
  });

  test("an address that does not parse shows the slot's label", () => {
    expect(federationDisplayForm("not a url")).toBeUndefined();
    expect(federationDisplayForm("mailto:someone")).toBeUndefined();
    expect(federationDisplayForm("https://x.example/")).toBe("https://x.example");
  });

  test("the data path reads the peer's real host from the IR", () => {
    const manifest = dataPathManifest(lower(parseSpec(SPEC)));
    expect(manifest.entries).toContainEqual({
      kind: "federation",
      label: "sub_agents.peer.federation.url",
      provider: "federation",
      host: "peer.example",
      origin: "https://peer.example",
      locality: "remote",
    });
    expect(manifest.entries).toContainEqual({
      kind: "model",
      label: "agent.model",
      provider: "anthropic",
      host: "api.anthropic.com",
      fixed: true,
      locality: "remote",
    });
  });

  test("every model slot, embedder, trace exporter and MCP server is on the data path", () => {
    const ir = lower(
      parseSpec(`
name: local
target: cli
agent:
  model: local/qwen3@http://localhost:11434/v1
  instructions: hi
  model_fallbacks:
    - "local/llama3@http://[::1]:8080/v1"
compaction:
  model: local/qwen3@http://192.0.2.7:11434/v1
memory:
  embedder: mock/deterministic
observability:
  otel:
    endpoint: http://127.0.0.1:4318
mcp_servers:
  search:
    transport: sse
    url: https://mcp.example.com/sse
`),
    );
    const entries = dataPathManifest(ir).entries;
    const where = (label: string) => entries.find((e) => e.label === label);
    expect(where("agent.model")?.locality).toBe("loopback");
    expect(where("agent.model_fallbacks[0]")?.locality).toBe("loopback");
    expect(where("compaction.model")).toMatchObject({ host: "192.0.2.7", locality: "remote" });
    expect(where("memory.embedder")?.locality).toBe("loopback");
    expect(where("observability.otel.endpoint")?.locality).toBe("loopback");
    expect(where("mcp_servers.search")).toMatchObject({ kind: "tool", host: "mcp.example.com" });
    // Every slot the walk lists (but the peers, read separately) is on the path.
    for (const slot of enumerateModelSlots(ir)) {
      if (slot.kind === "federation") continue;
      expect(where(slot.label)).toBeDefined();
    }
  });
});

test("the IR's data path and the router agree on where each model string goes", () => {
  for (const model of [
    "claude-sonnet-4-6",
    "openai/gpt-4o",
    "gemini/gemini-2.5-flash",
    "bedrock/anthropic.claude-sonnet-4-v1:0",
    "vertex/claude-sonnet-4-5",
    "vertex/gemini-2.5-pro",
    "azure/my-deployment",
    ...Object.keys(OPENAI_COMPAT_HOSTS).map((name) => `${name}/some-model`),
    "local/qwen3",
    "local/qwen3@http://localhost:11434/v1",
    "local/qwen3@http://[::1]:8080/v1",
    "local/qwen3@http://0.0.0.0:11434/v1",
    "local/qwen3@http://192.0.2.7:8000/v1",
  ]) {
    const ir = modelDataPath(model, "x");
    const router = modelEndpointOf(model, {});
    expect([model, ir.provider, ir.locality, ir.fixed === true]).toEqual([
      model,
      router.provider,
      router.locality,
      router.fixed === true,
    ]);
    // A grant is checked against the first and a run against the second: the same host.
    expect([model, ir.host]).toEqual([model, router.host]);
  }
});
