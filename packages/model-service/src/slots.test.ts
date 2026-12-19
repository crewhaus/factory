import { describe, expect, test } from "bun:test";
import { DEFAULT_PRICING, mergeDeclaredPricing, resolvePricing } from "@crewhaus/cost-tracker";
import type { DataPathManifest } from "@crewhaus/ir/slots";
import { modelDataPath } from "@crewhaus/ir/slots";
import { wireModels, withoutCollidingDeclaredPrices } from "./index";
import { fenceFor, withBootInputs } from "./slots";

const LOCAL: DataPathManifest = {
  entries: [
    modelDataPath("local/qwen3@http://localhost:11434/v1", "agent.model"),
    {
      kind: "tool",
      label: "mcp_servers.search",
      provider: "mcp:search",
      host: "mcp.example.com",
      locality: "remote",
    },
  ],
};
const MIXED: DataPathManifest = {
  entries: [...LOCAL.entries, modelDataPath("claude-haiku-4-5", "compaction.model")],
};

describe("fenceFor", () => {
  test("any arms no fence and refuses nothing", () => {
    expect(fenceFor("any", MIXED)).toEqual({ fence: undefined, refused: [], allLocal: false });
  });

  test("local-only refuses every remote place that carries the conversation", () => {
    const decision = fenceFor("local-only", MIXED);
    expect(decision.fence).toEqual({ mode: "this-computer" });
    expect(decision.refused.map((e) => e.label)).toEqual(["compaction.model"]);
    expect(decision.allLocal).toBe(false);
  });

  test("a tool-only remote place leaves this computer on offer", () => {
    const decision = fenceFor("local-only", LOCAL);
    expect(decision.refused).toEqual([]);
    expect(decision.allLocal).toBe(true);
  });

  test("a listed grant must cover every remote place", () => {
    expect(
      fenceFor({ mode: "listed", providers: ["anthropic"], hosts: [] }, MIXED).refused,
    ).toEqual([]);
    expect(
      fenceFor({ mode: "listed", providers: ["openai"], hosts: [] }, MIXED).refused.map(
        (e) => e.label,
      ),
    ).toEqual(["compaction.model"]);
  });
});

describe("withBootInputs", () => {
  test("a --model override replaces the agent's slots; the classifier model is added", () => {
    const booted = withBootInputs(LOCAL, {
      modelOverride: "claude-sonnet-4-6",
      classifierModel: "openai/gpt-4o-mini",
    });
    expect(booted.entries.map((e) => [e.label, e.provider])).toEqual([
      ["--model", "anthropic"],
      ["mcp_servers.search", "mcp:search"],
      ["CREWHAUS_PI_CLASSIFIER_MODEL", "openai"],
    ]);
    expect(fenceFor("local-only", booted).refused.map((e) => e.label)).toEqual([
      "--model",
      "CREWHAUS_PI_CLASSIFIER_MODEL",
    ]);
  });

  test("a base-URL override moves its provider's entries", () => {
    const booted = withBootInputs(MIXED, { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9000" } });
    expect(booted.entries.find((e) => e.label === "compaction.model")).toEqual({
      kind: "model",
      label: "compaction.model",
      provider: "anthropic",
      host: "127.0.0.1",
      locality: "loopback",
    });
    expect(fenceFor("local-only", booted).refused).toEqual([]);
  });
});

describe("declared prices under a model override", () => {
  const FREE = { inputPer1M: 0, outputPer1M: 0 };
  const LOCAL_QWEN = "local/qwen3-coder@http://localhost:11434/v1";

  test("a declared price never prices another model's calls", () => {
    const wired = wireModels(
      { declaredPricing: { [LOCAL_QWEN]: FREE } } as never,
      { modelOverride: "together/qwen3-coder" } as never,
    ) as { declaredPricing?: Record<string, typeof FREE> };
    const table = mergeDeclaredPricing(DEFAULT_PRICING, wired.declaredPricing);
    expect(resolvePricing(table, "openai", "qwen3-coder")).toBeUndefined();
  });

  test("the model's own declared price is kept, and so is an unrelated one", () => {
    const declared = { [LOCAL_QWEN]: FREE, "local/llama3@http://localhost:1/v1": FREE };
    expect(withoutCollidingDeclaredPrices(declared, LOCAL_QWEN, "--model")).toBe(declared);
    expect(
      Object.keys(
        withoutCollidingDeclaredPrices(declared, "together/qwen3-coder", "--model") ?? {},
      ),
    ).toEqual(["local/llama3@http://localhost:1/v1"]);
  });

  test("with no override the declared prices pass through", () => {
    const declared = { [LOCAL_QWEN]: FREE };
    const wired = wireModels({ declaredPricing: declared } as never, {} as never) as {
      declaredPricing?: unknown;
    };
    expect(wired.declaredPricing).toBe(declared);
  });
});
