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
      origin: "http://127.0.0.1:9000",
      locality: "loopback",
    });
    expect(fenceFor("local-only", booted).refused).toEqual([]);
  });

  /** The host `model` goes to under `env`. */
  const at = (model: string, env: Record<string, string>) => {
    const booted = withBootInputs({ entries: [modelDataPath(model, "agent.model")] }, { env });
    const {
      kind: _kind,
      label: _label,
      family: _family,
      ...rest
    } = booted.entries[0] ?? {
      kind: "",
      label: "",
      family: undefined,
    };
    return rest as Record<string, unknown>;
  };

  for (const [name, model] of [
    ["ANTHROPIC_BASE_URL", "claude-sonnet-4-6"],
    ["OPENAI_BASE_URL", "openai/gpt-4o"],
    ["AZURE_OPENAI_ENDPOINT", "azure/dep"],
    ["AWS_ENDPOINT_URL", "bedrock/anthropic.claude-3-haiku"],
    ["AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "bedrock/anthropic.claude-3-haiku"],
  ] as const) {
    test(`${name} moves its provider's models, and no other`, () => {
      const env = { [name]: "https://moved.example/v1" };
      expect(at(model, env)).toMatchObject({ host: "moved.example", locality: "remote" });
      expect(at(model, env)).not.toHaveProperty("fixed");
      expect(at("groq/llama", env)).toEqual(at("groq/llama", {}));
      expect(at("vertex/claude-sonnet-4-5", env)).toEqual(at("vertex/claude-sonnet-4-5", {}));
    });
  }

  test("the runtime-specific AWS name wins, and nothing of the other stays", () => {
    expect(
      at("bedrock/anthropic.claude-3-haiku", {
        AWS_ENDPOINT_URL_BEDROCK_RUNTIME: "https://runtime.example",
        AWS_ENDPOINT_URL: "http://127.0.0.1:9",
      }),
    ).toEqual({
      provider: "bedrock",
      host: "runtime.example",
      origin: "https://runtime.example",
      locality: "remote",
    });
  });

  test("each Vertex override moves only its own family", () => {
    const claude = "vertex/claude-sonnet-4-5";
    const gemini = "vertex/gemini-2.5-pro";
    const forGemini = { GOOGLE_VERTEX_BASE_URL: "https://g.example" };
    const forClaude = { ANTHROPIC_VERTEX_BASE_URL: "https://c.example" };
    expect(at(gemini, forGemini)).toMatchObject({ provider: "vertex", host: "g.example" });
    expect(at(claude, forGemini)).toMatchObject({
      host: "us-east5-aiplatform.googleapis.com",
      fixed: true,
    });
    expect(at(claude, forClaude)).toMatchObject({ provider: "vertex", host: "c.example" });
    expect(at(gemini, forClaude)).toMatchObject({
      host: "us-central1-aiplatform.googleapis.com",
      fixed: true,
    });
    expect(at(claude, { CLOUD_ML_REGION: "eu" })["host"]).toBe("aiplatform.eu.rep.googleapis.com");
  });

  test("a gemini/ model goes to Vertex AI under the flag, and to its override without it", () => {
    const model = "gemini/gemini-2.5-pro";
    const env = { GEMINI_API_KEY: "k", GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:9" };
    expect(at(model, env)).toMatchObject({ provider: "gemini", locality: "loopback" });
    expect(at(model, { ...env, GOOGLE_GENAI_USE_VERTEXAI: "true" })).toEqual({
      provider: "vertex",
      host: "us-central1-aiplatform.googleapis.com",
      fixed: true,
      locality: "remote",
    });
  });

  test("a plain-http place carries the proxy the environment gives it", () => {
    const env = { http_proxy: "http://proxy.example:3128" };
    const booted = withBootInputs(MIXED, { env });
    expect(booted.entries.map((e) => [e.label, e.via, e.locality])).toEqual([
      ["agent.model", [{ host: "proxy.example" }], "remote"],
      ["mcp_servers.search", undefined, "remote"],
      ["compaction.model", undefined, "remote"],
    ]);
    expect(fenceFor("local-only", withBootInputs(LOCAL, { env })).allLocal).toBe(false);
    const covered = withBootInputs(LOCAL, { env: { ...env, NO_PROXY: "localhost" } });
    expect(covered.entries[0]).toEqual(LOCAL.entries[0] as (typeof covered.entries)[number]);
    expect(fenceFor("local-only", covered).allLocal).toBe(true);
    // A model the environment moves to a plain-http host is judged there.
    const moved = at("claude-sonnet-4-6", { ...env, ANTHROPIC_BASE_URL: "http://127.0.0.1:9" });
    expect(moved).toMatchObject({ via: [{ host: "proxy.example" }], locality: "remote" });
  });

  test("only the exact name localhost is this computer", () => {
    const entry = modelDataPath("local/m@http://collector.localhost:8000/v1", "agent.model");
    expect(entry).toMatchObject({ host: "collector.localhost", locality: "remote" });
    expect(fenceFor("local-only", { entries: [entry] }).refused).toEqual([entry]);
    const dotted = modelDataPath("local/m@http://localhost.:11434/v1", "agent.model");
    expect(dotted).toMatchObject({ host: "localhost.", locality: "remote" });
    expect(fenceFor("local-only", { entries: [dotted] }).refused).toEqual([dotted]);
  });

  test("a base URL that is not http or https is refused under this-computer", () => {
    for (const [model, env] of [
      ["claude-sonnet-4-6", { ANTHROPIC_BASE_URL: "s3://localhost" }],
      ["local/m@s3://localhost/v1", {}],
    ] as const) {
      const booted = withBootInputs({ entries: [modelDataPath(model, "agent.model")] }, { env });
      expect(booted.entries[0]).not.toHaveProperty("host");
      expect(fenceFor("local-only", booted).refused).toHaveLength(1);
      expect(fenceFor("local-only", booted).allLocal).toBe(false);
    }
  });

  test("an https place on this computer carries its proxy, and every place does with no certificate check", () => {
    const env = { HTTPS_PROXY: "http://proxy.example:3128" };
    const via = [{ host: "proxy.example" }];
    expect(at("local/m@https://localhost:8443/v1", env)).toMatchObject({ via, locality: "remote" });
    expect(at("local/m@https://localhost:8443/v1", { ...env, NO_PROXY: "localhost" })).toEqual({
      provider: "local",
      host: "localhost",
      origin: "https://localhost:8443",
      locality: "loopback",
    });
    for (const model of ["claude-sonnet-4-6", "groq/llama", "vertex/claude-sonnet-4-5"]) {
      expect(at(model, env)).not.toHaveProperty("via");
      expect(at(model, { ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" })).toMatchObject({ via });
      expect(at(model, { ...env, SSL_CERT_FILE: "/etc/ssl/corp.pem" })).toMatchObject({ via });
    }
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
