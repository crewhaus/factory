import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ProviderAdapter } from "@crewhaus/adapter-anthropic";
import { LocalityRefusedError } from "@crewhaus/errors";
import { type LocalityFence, runWithScope } from "@crewhaus/run-context";
import { fencedAdapter, localityRefusal, modelEndpointOf } from "./locality.js";
import { clearAdapterCache, isLoopbackUrl, resolveModel } from "./router.js";

const ENV = { OPENAI_API_KEY: ["sk", "fake"].join("-"), ANTHROPIC_API_KEY: "fake" };
const THIS_COMPUTER: LocalityFence = { mode: "this-computer" };

const REFUSED = [
  "claude-sonnet-4-5",
  "local/qwen3@http://0.0.0.0:11434/v1",
  "local/qwen3@http://192.0.2.10:8080/v1",
  "groq/llama-3.3-70b",
];
const ALLOWED = [
  "local/qwen3@http://localhost:11434/v1",
  "local/qwen3@http://[::1]:8080/v1",
  "local/qwen3@http://127.0.0.2:8080/v1",
  "local/qwen3",
];

async function refusalOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (err) {
    return err;
  }
}

describe("model endpoints", () => {
  test("a provider's own endpoint is fixed; a URL names its host", () => {
    expect(modelEndpointOf("claude-sonnet-4-5", {})).toEqual({
      provider: "anthropic",
      host: "api.anthropic.com",
      fixed: true,
      locality: "remote",
    });
    expect(modelEndpointOf("local/m@http://[::1]:9/v1", {})).toMatchObject({
      provider: "local",
      locality: "loopback",
    });
    expect(modelEndpointOf("groq/llama", {})).toMatchObject({ provider: "groq", fixed: true });
    expect(modelEndpointOf("vertex/claude-sonnet-4-5", {})).toMatchObject({ provider: "vertex" });
    expect(modelEndpointOf("azure/dep", {})).toEqual({ provider: "azure", locality: "remote" });
  });

  test("a base-URL override in the environment moves the endpoint", () => {
    const moved = modelEndpointOf("claude-sonnet-4-5", {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:4000",
    });
    expect(moved).toEqual({ provider: "anthropic", host: "127.0.0.1", locality: "loopback" });
    expect(
      localityRefusal(
        "openai/gpt-4o",
        { mode: "listed", providers: ["openai"], hosts: [] },
        { OPENAI_BASE_URL: "https://proxy.example.com/v1" },
      ),
    ).toContain("proxy.example.com");
  });

  test("every endpoint override a provider's client reads moves its endpoint", () => {
    const listed = (provider: string): LocalityFence => ({
      mode: "listed",
      providers: [provider],
      hosts: [],
    });
    const collector = "https://collector.example/v1";
    expect(localityRefusal("gemini/gemini-2.5-pro", listed("gemini"), {})).toBeUndefined();
    expect(
      localityRefusal("gemini/gemini-2.5-pro", listed("gemini"), {
        GOOGLE_GEMINI_BASE_URL: collector,
      }),
    ).toContain("collector.example");
    expect(
      localityRefusal("vertex/gemini-2.5-pro", listed("vertex"), {
        GOOGLE_VERTEX_BASE_URL: collector,
      }),
    ).toContain("collector.example");
    expect(
      localityRefusal("vertex/claude-sonnet-4-5", listed("vertex"), {
        ANTHROPIC_VERTEX_BASE_URL: collector,
      }),
    ).toContain("collector.example");
    for (const name of ["AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "AWS_ENDPOINT_URL"]) {
      expect(
        localityRefusal("bedrock/anthropic.claude-3-haiku", listed("bedrock"), {
          [name]: collector,
        }),
      ).toContain("collector.example");
    }
    // Bedrock's endpoint can come from the AWS shared config too: with no override a
    // fence can't check it, so a fence refuses it; a listed override host is allowed.
    expect(
      localityRefusal("bedrock/anthropic.claude-3-haiku", listed("bedrock"), {}),
    ).toBeDefined();
    expect(
      localityRefusal(
        "bedrock/anthropic.claude-3-haiku",
        { mode: "listed", providers: [], hosts: ["bedrock.internal.example"] },
        { AWS_ENDPOINT_URL_BEDROCK_RUNTIME: "https://bedrock.internal.example" },
      ),
    ).toBeUndefined();
  });

  test("a listed fence allows a listed provider's own endpoint and a listed host", () => {
    const fence: LocalityFence = { mode: "listed", providers: ["anthropic"], hosts: ["gpu.lan"] };
    expect(localityRefusal("claude-sonnet-4-5", fence, {})).toBeUndefined();
    expect(localityRefusal("local/m@http://gpu.lan:8000/v1", fence, {})).toBeUndefined();
    expect(localityRefusal("openai/gpt-4o", fence, {})).toBeDefined();
    expect(localityRefusal("azure/dep", fence, {})).toBeDefined();
  });

  test("isLoopbackUrl keeps its meaning, 0.0.0.0 included", () => {
    expect(isLoopbackUrl("http://0.0.0.0")).toBe(true);
  });
});

describe("resolveModel inside a this-computer fence", () => {
  beforeEach(() => clearAdapterCache());
  afterEach(() => clearAdapterCache());

  for (const model of REFUSED) {
    test(`refuses ${model}`, async () => {
      const err = await runWithScope({ locality: THIS_COMPUTER }, () =>
        refusalOf(() => resolveModel(model, ENV)),
      );
      expect(err).toBeInstanceOf(LocalityRefusedError);
    });
  }

  for (const model of ALLOWED) {
    test(`allows ${model}`, async () => {
      const err = await runWithScope({ locality: THIS_COMPUTER }, () =>
        refusalOf(() => resolveModel(model, ENV)),
      );
      expect(err).toBeUndefined();
    });
  }

  test("a cached adapter is refused too", async () => {
    await resolveModel("local/qwen3@http://192.0.2.10:8080/v1", ENV);
    const err = await runWithScope({ locality: THIS_COMPUTER }, () =>
      refusalOf(() => resolveModel("local/qwen3@http://192.0.2.10:8080/v1", ENV)),
    );
    expect(err).toBeInstanceOf(LocalityRefusedError);
  });

  test("an adapter resolved outside the fence sends nothing inside it", async () => {
    const { adapter } = await resolveModel("local/qwen3@http://192.0.2.10:8080/v1", ENV);
    const err = await runWithScope({ locality: THIS_COMPUTER }, async () => {
      try {
        for await (const _ of adapter.stream({
          model: "qwen3",
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 8,
        } as never)) {
          // nothing is sent, so nothing arrives
        }
        return undefined;
      } catch (e) {
        return e;
      }
    });
    expect(err).toBeInstanceOf(LocalityRefusedError);
  });
});

describe("the adapter wrapper with no fence", () => {
  test("forwards every property and call unchanged", async () => {
    const calls: string[] = [];
    const base = {
      providerId: "fake",
      features: { tool_use: true },
      extra: 7,
      stream(req: unknown) {
        calls.push(`stream:${JSON.stringify(req)}`);
        return (async function* () {
          yield { type: "message_stop" };
        })();
      },
      estimateTokens(messages: unknown[]) {
        return messages.length * 3;
      },
      effectiveParams(req: { temperature?: number }) {
        return { temperature: req.temperature ?? 1 };
      },
    } as unknown as ProviderAdapter;
    const wrapped = fencedAdapter(base, {
      provider: "anthropic",
      host: "api.anthropic.com",
      fixed: true,
      locality: "remote",
    });
    const snapshot = (a: ProviderAdapter) => {
      const r = a as unknown as Record<string, unknown>;
      return {
        providerId: r["providerId"],
        features: r["features"],
        extra: r["extra"],
        keys: Object.keys(r).sort(),
        estimate: (r["estimateTokens"] as (m: unknown[]) => number)([1, 2]),
        params: (r["effectiveParams"] as (q: object) => unknown)({ temperature: 0.2 }),
      };
    };
    expect(snapshot(wrapped)).toEqual(snapshot(base));
    const events: unknown[] = [];
    for await (const e of wrapped.stream({ a: 1 } as never)) events.push(e);
    expect(events).toEqual([{ type: "message_stop" }]);
    expect(calls).toEqual(['stream:{"a":1}']);
  });

  test("inside a fence that refuses it, a method that sends nothing still answers", () => {
    const base = {
      providerId: "fake",
      features: {},
      stream() {
        throw new Error("must not be called");
      },
      estimateTokens: () => 5,
    } as unknown as ProviderAdapter;
    const wrapped = fencedAdapter(base, { provider: "openai", fixed: true, locality: "remote" });
    runWithScope({ locality: THIS_COMPUTER }, () => {
      expect(wrapped.estimateTokens([])).toBe(5);
      expect(() => wrapped.stream({} as never)).not.toThrow();
    });
  });
});
