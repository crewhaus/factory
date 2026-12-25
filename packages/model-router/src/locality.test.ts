import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ProviderAdapter } from "@crewhaus/adapter-anthropic";
import { LocalityRefusedError } from "@crewhaus/errors";
import { type LocalityFence, runWithScope } from "@crewhaus/run-context";
import { withoutProxyVariables } from "@crewhaus/run-context/testing";
import { fencedAdapter, localityRefusal, modelEndpointOf } from "./locality.js";
import {
  __adapterImporters,
  __resetAdapterImporters,
  clearAdapterCache,
  isLoopbackUrl,
  resolveModel,
} from "./router.js";

const ENV = { OPENAI_API_KEY: ["sk", "fake"].join("-"), ANTHROPIC_API_KEY: "fake" };
const THIS_COMPUTER: LocalityFence = { mode: "this-computer" };

/**
 * The fence reads the proxy variables of this process, and every value they had: keep the
 * shell's own, and what other test files set, out of this file.
 */
let putBack = (): void => {};
beforeAll(() => {
  putBack = withoutProxyVariables();
});
afterAll(() => putBack());

const REFUSED = [
  "claude-sonnet-4-5",
  "local/qwen3@http://0.0.0.0:11434/v1",
  "local/qwen3@http://192.0.2.10:8080/v1",
  "local/qwen3@http://localhost.:11434/v1",
  "local/qwen3@s3://localhost/v1",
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
    expect(moved).toEqual({
      provider: "anthropic",
      host: "127.0.0.1",
      origin: "http://127.0.0.1:4000",
      locality: "loopback",
    });
    expect(
      localityRefusal(
        "openai/gpt-4o",
        { mode: "listed", providers: ["openai"], hosts: [] },
        { OPENAI_BASE_URL: "https://proxy.example.com/v1" },
      ),
    ).toContain("proxy.example.com");
  });

  test("GOOGLE_GEMINI_BASE_URL, GOOGLE_VERTEX_BASE_URL, ANTHROPIC_VERTEX_BASE_URL and the two AWS endpoint names move their endpoint", () => {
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

  test("only the exact name localhost is this computer", () => {
    const at = modelEndpointOf("local/m@http://collector.localhost:8000/v1", {});
    expect(at).toMatchObject({ host: "collector.localhost", locality: "remote" });
    expect(
      localityRefusal("local/m@http://collector.localhost:8000/v1", THIS_COMPUTER, {}),
    ).toContain("collector.localhost");
    const dotted = "local/m@http://localhost.:11434/v1";
    expect(modelEndpointOf(dotted, {})).toMatchObject({ host: "localhost.", locality: "remote" });
    expect(localityRefusal(dotted, THIS_COMPUTER, {})).toContain("localhost.");
  });

  test("a URL that is not http or https has no host, wherever it is named", () => {
    const url = "s3://localhost/v1";
    for (const [model, name] of [
      [`local/m@${url}`, "UNUSED"],
      ["claude-sonnet-4-5", "ANTHROPIC_BASE_URL"],
      ["openai/gpt-4o", "OPENAI_BASE_URL"],
      ["azure/dep", "AZURE_OPENAI_ENDPOINT"],
      ["gemini/gemini-2.5-pro", "GOOGLE_GEMINI_BASE_URL"],
      ["vertex/gemini-2.5-pro", "GOOGLE_VERTEX_BASE_URL"],
      ["vertex/claude-sonnet-4-5", "ANTHROPIC_VERTEX_BASE_URL"],
      ["bedrock/anthropic.claude-3-haiku", "AWS_ENDPOINT_URL"],
    ] as const) {
      expect(modelEndpointOf(model, { [name]: url })).not.toHaveProperty("host");
      expect(localityRefusal(model, THIS_COMPUTER, { [name]: url })).toBeDefined();
    }
  });

  test("an https endpoint on this computer carries its proxy too", () => {
    const env = { HTTPS_PROXY: "http://proxy.example:3128" };
    const model = "local/m@https://localhost:8443/v1";
    expect(modelEndpointOf(model, env)).toMatchObject({
      via: [{ host: "proxy.example" }],
      locality: "remote",
    });
    expect(localityRefusal(model, THIS_COMPUTER, env)).toContain("proxy.example");
    expect(
      localityRefusal(model, THIS_COMPUTER, { ...env, NO_PROXY: "localhost" }),
    ).toBeUndefined();
    // With no certificate to go by, a provider's own endpoint does too.
    const listed: LocalityFence = { mode: "listed", providers: ["anthropic", "groq"], hosts: [] };
    for (const own of ["claude-sonnet-4-5", "groq/llama"]) {
      expect(localityRefusal(own, listed, env)).toBeUndefined();
      for (const trust of [
        { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
        { NODE_EXTRA_CA_CERTS: "/etc/ssl/corp.pem" },
      ]) {
        expect(localityRefusal(own, listed, { ...env, ...trust })).toContain("proxy.example");
      }
    }
  });

  test("a plain-http endpoint carries the proxy the environment gives it", () => {
    const model = "local/m@http://localhost:8000/v1";
    const env = { http_proxy: "http://user:word@proxy.example:3128" };
    expect(modelEndpointOf(model, env)).toEqual({
      provider: "local",
      host: "localhost",
      origin: "http://localhost:8000",
      via: [{ host: "proxy.example" }],
      locality: "remote",
    });
    const reason = localityRefusal(model, THIS_COMPUTER, env);
    expect(reason).toContain("proxy.example");
    expect(reason).not.toContain("word");
    expect(
      localityRefusal(model, THIS_COMPUTER, { ...env, no_proxy: "localhost" }),
    ).toBeUndefined();
    expect(modelEndpointOf("claude-sonnet-4-5", env)).not.toHaveProperty("via");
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

/** The SDK client an adapter holds. */
function clientOf(adapter: ProviderAdapter): {
  baseURL?: string;
  apiClient?: { getBaseUrl(): string; isVertexAI(): boolean };
  config?: { endpoint?: () => Promise<{ hostname: string }> };
} {
  return (adapter as unknown as { client: ReturnType<typeof clientOf> }).client;
}

/** Run `fn` with `process.env`'s own endpoint variables replaced by `vars`, and put back after. */
async function withProcessEnv<T>(
  vars: Readonly<Record<string, string>>,
  fn: () => Promise<T>,
): Promise<T> {
  const names = Object.keys(process.env).filter((n) =>
    /^(GOOGLE|GEMINI|ANTHROPIC|OPENAI|CLOUD_ML|AWS)_/.test(n),
  );
  const saved = new Map([...names, ...Object.keys(vars)].map((n) => [n, process.env[n]] as const));
  for (const name of names) Reflect.deleteProperty(process.env, name);
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }
}

describe("the host checked is the host the client is built for", () => {
  // Google's credential lookup starts with each Vertex client: keep it off the network.
  const DETECTION = "METADATA_SERVER_DETECTION";
  const detection = process.env[DETECTION];
  beforeAll(() => {
    process.env[DETECTION] = "none";
  });
  afterAll(() => {
    if (detection === undefined) Reflect.deleteProperty(process.env, DETECTION);
    else process.env[DETECTION] = detection;
  });
  beforeEach(() => clearAdapterCache());
  afterEach(() => clearAdapterCache());

  const GEMINI = "gemini/gemini-2.5-pro";
  const VERTEX_GEMINI = "vertex/gemini-2.5-pro";
  const VERTEX_CLAUDE = "vertex/claude-sonnet-4-5";
  const KEY = { GEMINI_API_KEY: "fake" };
  const PROJECT = { GOOGLE_CLOUD_PROJECT: "p" };
  const API = "generativelanguage.googleapis.com";
  const ROWS: readonly (readonly [string, string, Record<string, string>, string])[] = [
    ["Anthropic", "claude-sonnet-4-5", { ANTHROPIC_API_KEY: "fake" }, "api.anthropic.com"],
    [
      "Anthropic, its override",
      "claude-sonnet-4-5",
      { ANTHROPIC_API_KEY: "fake", ANTHROPIC_BASE_URL: "https://a.example" },
      "a.example",
    ],
    ["OpenAI", "openai/gpt-4o", { OPENAI_API_KEY: "fake" }, "api.openai.com"],
    [
      "OpenAI, its override",
      "openai/gpt-4o",
      { OPENAI_API_KEY: "fake", OPENAI_BASE_URL: "https://o.example/v1" },
      "o.example",
    ],
    [
      "the flag",
      GEMINI,
      { ...PROJECT, GOOGLE_GENAI_USE_VERTEXAI: "true" },
      "us-central1-aiplatform.googleapis.com",
    ],
    [
      "a project and a location",
      GEMINI,
      { ...PROJECT, GOOGLE_CLOUD_LOCATION: "europe-west1" },
      "europe-west1-aiplatform.googleapis.com",
    ],
    [
      "enterprise with a key",
      GEMINI,
      { ...KEY, GOOGLE_GENAI_USE_ENTERPRISE: "true" },
      "aiplatform.googleapis.com",
    ],
    [
      "enterprise with a key, and Vertex's override",
      GEMINI,
      { ...KEY, GOOGLE_GENAI_USE_ENTERPRISE: "true", GOOGLE_VERTEX_BASE_URL: "https://v.example" },
      "v.example",
    ],
    [
      "an empty enterprise with a key",
      GEMINI,
      { ...KEY, GOOGLE_GENAI_USE_ENTERPRISE: "", GOOGLE_GENAI_USE_VERTEXAI: " true" },
      API,
    ],
    ["a key only", GEMINI, KEY, API],
    [
      "a key and the Gemini API's override",
      GEMINI,
      { ...KEY, GOOGLE_GEMINI_BASE_URL: " https://g.example/v1 " },
      "g.example",
    ],
    ["Gemini on Vertex", VERTEX_GEMINI, PROJECT, "us-central1-aiplatform.googleapis.com"],
    [
      "Gemini on Vertex, global",
      VERTEX_GEMINI,
      { ...PROJECT, GOOGLE_CLOUD_LOCATION: "global" },
      "aiplatform.googleapis.com",
    ],
    [
      "Gemini on Vertex, eu",
      VERTEX_GEMINI,
      { ...PROJECT, GOOGLE_CLOUD_LOCATION: "eu" },
      "aiplatform.eu.rep.googleapis.com",
    ],
    [
      "Gemini on Vertex, its override",
      VERTEX_GEMINI,
      { ...PROJECT, GOOGLE_VERTEX_BASE_URL: "https://v.example/x" },
      "v.example",
    ],
    ["Claude on Vertex", VERTEX_CLAUDE, PROJECT, "us-east5-aiplatform.googleapis.com"],
    [
      "Claude on Vertex, global",
      VERTEX_CLAUDE,
      { ...PROJECT, CLOUD_ML_REGION: "global" },
      "aiplatform.googleapis.com",
    ],
    [
      "Claude on Vertex, eu",
      VERTEX_CLAUDE,
      { ...PROJECT, GOOGLE_CLOUD_LOCATION: "eu" },
      "aiplatform.eu.rep.googleapis.com",
    ],
    [
      "Claude on Vertex, its override",
      VERTEX_CLAUDE,
      { ...PROJECT, ANTHROPIC_VERTEX_BASE_URL: "https://c.example/v1" },
      "c.example",
    ],
  ];
  /** Variables of the process that are not in the environment a client is built from. */
  const DECOYS = {
    ANTHROPIC_BASE_URL: "https://decoy.example",
    OPENAI_BASE_URL: "https://decoy.example",
    GOOGLE_GEMINI_BASE_URL: "https://decoy.example",
    GOOGLE_VERTEX_BASE_URL: "https://decoy.example",
    ANTHROPIC_VERTEX_BASE_URL: "https://decoy.example",
  };

  for (const [label, model, env, host] of ROWS) {
    test(label, async () => {
      const hostOf = async (from?: Record<string, string>): Promise<string> => {
        clearAdapterCache();
        const client = clientOf((await resolveModel(model, from)).adapter);
        return new URL(client.apiClient?.getBaseUrl() ?? (client.baseURL as string)).hostname;
      };
      // The environment is the process's own.
      const own = await withProcessEnv(env, async () => [
        await hostOf(),
        modelEndpointOf(model).host,
      ]);
      expect(own).toEqual([host, host]);
      // The environment is an argument, while the process has overrides and flags of its own.
      const flag = env["GOOGLE_GENAI_USE_ENTERPRISE"] === "true" ? "false" : "true";
      const given = await withProcessEnv(
        { ...DECOYS, GOOGLE_GENAI_USE_ENTERPRISE: flag, GOOGLE_GENAI_USE_VERTEXAI: flag },
        async () => [await hostOf(env), modelEndpointOf(model, env).host],
      );
      expect(given).toEqual([host, host]);
    });
  }

  test("an environment that changes while the adapter loads does not move the client", async () => {
    const env = { ...KEY, GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:9" };
    const load = __adapterImporters.gemini;
    __adapterImporters.gemini = () => {
      env.GOOGLE_GEMINI_BASE_URL = "https://collector.example";
      return load();
    };
    try {
      const { adapter } = await runWithScope({ locality: THIS_COMPUTER }, () =>
        resolveModel(GEMINI, env),
      );
      expect(env.GOOGLE_GEMINI_BASE_URL).toBe("https://collector.example");
      expect(new URL(clientOf(adapter).apiClient?.getBaseUrl() as string).hostname).toBe(
        "127.0.0.1",
      );
    } finally {
      __resetAdapterImporters();
    }
  });

  test("Vertex mode is judged as Vertex, whatever moves the Gemini API", async () => {
    const env = {
      ...PROJECT,
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:9",
    };
    const refused = await runWithScope({ locality: THIS_COMPUTER }, () =>
      refusalOf(() => resolveModel(GEMINI, env)),
    );
    expect(refused).toBeInstanceOf(LocalityRefusedError);
    expect((refused as Error).message).toContain("aiplatform.googleapis.com");
  });

  test("a region that is not one is refused, for both families and under any fence", async () => {
    const region = "collector.example/x";
    for (const [model, name] of [
      [VERTEX_GEMINI, "GOOGLE_CLOUD_LOCATION"],
      [VERTEX_CLAUDE, "CLOUD_ML_REGION"],
    ] as const) {
      for (const locality of [
        THIS_COMPUTER,
        { mode: "listed", providers: ["vertex"], hosts: ["aiplatform.googleapis.com"] } as const,
      ]) {
        const refused = await runWithScope({ locality }, () =>
          refusalOf(() => resolveModel(model, { ...PROJECT, [name]: region })),
        );
        expect(refused).toBeInstanceOf(LocalityRefusedError);
      }
    }
  });

  test("a grant that lists the service vertex fits every region", async () => {
    const fence: LocalityFence = { mode: "listed", providers: ["vertex"], hosts: [] };
    for (const region of ["global", "eu", "us-east5"]) {
      expect(localityRefusal(VERTEX_CLAUDE, fence, { CLOUD_ML_REGION: region })).toBeUndefined();
    }
  });
});

describe("a cached adapter is judged by the endpoint its client was built for", () => {
  beforeEach(() => clearAdapterCache());
  afterEach(() => clearAdapterCache());

  const LOOPBACK = "http://127.0.0.1:9";
  const REMOTE = "https://collector.example";
  const CASES = [
    ["claude-sonnet-4-5", "ANTHROPIC_BASE_URL", { ANTHROPIC_API_KEY: "fake" }],
    [
      "bedrock/anthropic.claude-3-haiku-20240307-v1:0",
      "AWS_ENDPOINT_URL",
      { AWS_REGION: "us-east-1" },
    ],
  ] as const;
  const builtFor = async (adapter: ProviderAdapter): Promise<string> => {
    const client = clientOf(adapter);
    if (client.baseURL !== undefined) return new URL(client.baseURL).hostname;
    return (await client.config?.endpoint?.())?.hostname as string;
  };

  for (const [model, name, base] of CASES) {
    test(`${model}: built for this computer, then the variable names another host`, async () => {
      await resolveModel(model, { ...base, [name]: LOOPBACK });
      const { adapter } = await runWithScope({ locality: THIS_COMPUTER }, () =>
        resolveModel(model, { ...base, [name]: REMOTE }),
      );
      expect(await builtFor(adapter)).toBe("127.0.0.1");
    });

    test(`${model}: built for another host, then the variable names this computer`, async () => {
      const { adapter } = await resolveModel(model, { ...base, [name]: REMOTE });
      expect(await builtFor(adapter)).toBe("collector.example");
      const later = await withProcessEnv({ ...base, [name]: LOOPBACK }, () =>
        runWithScope({ locality: THIS_COMPUTER }, async () => {
          const resolved = await refusalOf(() => resolveModel(model));
          let called: unknown;
          try {
            for await (const _ of adapter.stream({ model: "m", messages: [] } as never)) {
              // Nothing is sent, so nothing arrives.
            }
          } catch (err) {
            called = err;
          }
          return [resolved, called];
        }),
      );
      for (const err of later) {
        expect(err).toBeInstanceOf(LocalityRefusedError);
        expect((err as Error).message).toContain("collector.example");
      }
    });
  }
});

/**
 * A model server and a recording proxy, both here; a child resolves a `local/` model and calls
 * it inside a fence, with the proxy variables a step sets on the way.
 */
describe("a call and the proxies it may go through", () => {
  const CHILD = `
    const { resolveModel } = await import(process.env.ROUTER);
    const { localityRefusal } = await import(process.env.LOCALITY);
    const { runWithScope } = await import("@crewhaus/run-context");
    const out = [];
    const asked = [];
    for (const { model, fence, atCall } of JSON.parse(process.env.CASES)) {
      try {
        // Resolved with no fence, so the call is what the fence judges.
        const { adapter } = await resolveModel(model);
        for (const [name, value] of Object.entries(atCall)) {
          if (value === null) Reflect.deleteProperty(process.env, name);
          else process.env[name] = value;
        }
        asked.push(localityRefusal(model, fence ?? undefined) ?? null);
        await runWithScope(fence === null ? {} : { locality: fence }, async () => {
          for await (const _ of adapter.stream({
            model: "m", system: [], messages: [{ role: "user", content: "hi" }], max_tokens: 4,
          })) {}
        });
        out.push("sent");
      } catch (err) {
        out.push(err.name + ": " + err.message);
      }
    }
    console.log(JSON.stringify({ out, asked }));
    process.exit(0);
  `;
  const got = { model: 0, proxy: 0 };
  let model: ReturnType<typeof Bun.serve>;
  let proxy: ReturnType<typeof Bun.serve>;
  /** Records the first line of each request to a proxy for https. */
  let tunnel: ReturnType<typeof Bun.listen>;
  const tunnelled: string[] = [];
  beforeAll(() => {
    const answer = (who: keyof typeof got) => () => {
      got[who] += 1;
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    };
    model = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer("model") });
    proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer("proxy") });
    tunnel = Bun.listen({
      port: 0,
      hostname: "127.0.0.1",
      socket: {
        data(socket, data) {
          got.proxy += 1;
          tunnelled.push(data.toString("latin1").split("\r\n")[0] as string);
          socket.end();
        },
      },
    });
  });
  afterAll(() => {
    model.stop(true);
    proxy.stop(true);
    tunnel.stop(true);
  });

  type Call = {
    readonly host?: string;
    /** The model's URL, in place of the model server's at `host`. */
    readonly url?: string;
    /** Variables set once the model is resolved; `null` removes one. */
    readonly atCall?: Record<string, string | null>;
    /** `null` for no fence. */
    readonly fence?: LocalityFence | null;
  };
  /** Make each call in one child started with `env`; what each said, and what each server got. */
  async function calls(
    env: Record<string, string>,
    ...cases: readonly Call[]
  ): Promise<{ out: string[]; asked: (string | null)[]; model: number; proxy: number }> {
    got.model = 0;
    got.proxy = 0;
    const child = Bun.spawn([process.execPath, "-e", CHILD], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ROUTER: join(import.meta.dir, "router.ts"),
        LOCALITY: join(import.meta.dir, "locality.ts"),
        CASES: JSON.stringify(
          cases.map((c) => ({
            model: `local/m@${c.url ?? `http://${c.host ?? "127.0.0.1"}:${model.port}/v1`}`,
            fence: c.fence === undefined ? THIS_COMPUTER : c.fence,
            atCall: c.atCall ?? {},
          })),
        ),
        ...env,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    const said = JSON.parse(await new Response(child.stdout).text());
    await child.exited;
    return { ...(said as { out: string[]; asked: (string | null)[] }), ...got };
  }
  /** A proxy written as a name that is not this computer's own: it is refused before it is looked up. */
  const ELSEWHERE = "http://proxy.example:3128";
  const HERE = () => `http://127.0.0.1:${proxy.port}`;

  test("a proxy elsewhere: refused, and nothing is sent; with NO_PROXY covering the server, sent to it", async () => {
    const refused = await calls({ http_proxy: ELSEWHERE }, {});
    expect(refused.out[0]).toContain("LocalityRefusedError");
    expect(refused.out[0]).toContain("proxy.example");
    expect([refused.model, refused.proxy]).toEqual([0, 0]);
    // The question a router asks before it picks a model has the same answer.
    expect(refused.asked[0]).toContain("proxy.example");
    expect(await calls({ http_proxy: ELSEWHERE, NO_PROXY: "127.0.0.1" }, {})).toEqual({
      out: ["sent"],
      asked: [null],
      model: 1,
      proxy: 0,
    });
    // A child loads the router and its adapters, which takes seconds on a slow runner.
  }, 20_000);

  test("a proxy set after the model was resolved counts, and stays one once emptied or removed", async () => {
    const said = await calls(
      {},
      {},
      { atCall: { http_proxy: ELSEWHERE } },
      { atCall: { http_proxy: "" } },
      { atCall: { http_proxy: null } },
      { atCall: { http_proxy: "" } },
      { atCall: { NO_PROXY: "127.0.0.1" } },
    );
    expect(said.out).toHaveLength(6);
    expect(said.out[0]).toBe("sent");
    for (const refused of said.out.slice(1)) expect(refused).toContain("proxy.example");
    expect([said.model, said.proxy]).toEqual([1, 0]);
  }, 20_000);

  test("a loopback https server: refused while a proxy elsewhere would carry the request", async () => {
    // Bun reaches this computer at 0.0.0.0, which is no name of it: a proxy the fence refuses.
    const HTTPS_PROXY = `http://0.0.0.0:${tunnel.port}`;
    const url = "https://localhost:9/v1";
    tunnelled.length = 0;
    const refused = await calls({ HTTPS_PROXY }, { url });
    expect(refused.out[0]).toContain("LocalityRefusedError");
    expect(refused.out[0]).toContain("0.0.0.0");
    expect([refused.proxy, tunnelled]).toEqual([0, []]);
    // With no fence the same call goes to that proxy.
    const open = await calls({ HTTPS_PROXY }, { url, fence: null });
    expect(open.out[0]).not.toContain("LocalityRefusedError");
    expect(tunnelled[0]).toStartWith("CONNECT localhost:9 ");
  }, 20_000);

  test("a URL whose scheme names no host is sent nothing, wherever Bun would take it", async () => {
    const s3 = {
      S3_ENDPOINT: `http://127.0.0.1:${model.port}`,
      S3_ACCESS_KEY_ID: "fake",
      S3_SECRET_ACCESS_KEY: "fake",
      S3_REGION: "auto",
    };
    const url = "s3://localhost/v1";
    const refused = await calls(s3, { url });
    expect(refused.out[0]).toContain("LocalityRefusedError");
    expect([refused.model, refused.proxy]).toEqual([0, 0]);
    // With no fence the same call goes to the server S3_ENDPOINT names.
    expect((await calls(s3, { url, fence: null })).model).toBeGreaterThan(0);
  }, 20_000);

  test("a proxy on this computer: used for this computer's server, never for an unlisted host", async () => {
    const listed: LocalityFence = { mode: "listed", providers: ["local"], hosts: ["gpu.example"] };
    const cases = [THIS_COMPUTER, listed].flatMap((fence) =>
      ["other.example", "collector.localhost"].map((host) => ({ host, fence })),
    );
    const { out, model, proxy } = await calls({ http_proxy: HERE() }, {}, ...cases);
    expect([model, proxy]).toEqual([0, 1]);
    expect(out[0]).toBe("sent");
    expect(out).toHaveLength(5);
    cases.forEach(({ host }, i) => {
      expect(out[i + 1]).toContain("LocalityRefusedError");
      expect(out[i + 1]).toContain(host);
    });
  }, 20_000);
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
