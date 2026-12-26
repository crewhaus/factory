/**
 * Catalog R12 `embedder` — provider-agnostic text embedding.
 *
 * Mirrors `model-router`'s prefix-grammar:
 *
 *   openai/text-embedding-3-small    → OpenAI Embeddings API
 *   voyage/voyage-3                  → Voyage AI
 *   cohere/embed-v3                  → Cohere (OpenAI-compat endpoint)
 *   gemini/gemini-embedding-001      → Google Generative Language REST API
 *   local/<model>@<base-url>         → OpenAI-compatible local server
 *   mock/deterministic               → in-process hashed BoW vectors (tests + smoke fallback)
 *
 * `embed(texts, opts?)` accepts up to 100 texts per call (provider rate
 * limit) and returns `number[][]` of equal length. Empty input returns
 * `[]` without making a network call.
 *
 * The mock backend produces a deterministic 256-dim vector based on a
 * hashed bag-of-words representation, suitable for the Section 21 smoke
 * test when `OPENAI_API_KEY` is unset.
 *
 * Layer R12. Pairs with `vector-store`, `tool-retrieve`, `pipeline-engine`.
 */

import { createHash } from "node:crypto";
import { CrewhausError, LocalityRefusedError } from "@crewhaus/errors";
import {
  type FenceEndpoint,
  endpointLocality,
  endpointOfUrl,
  requestRefusal,
} from "@crewhaus/run-context";

export type EmbedderProviderId = "openai" | "voyage" | "cohere" | "gemini" | "local" | "mock";

export type ParsedEmbedderModel = {
  readonly providerId: EmbedderProviderId;
  readonly modelId: string;
  readonly baseUrl?: string;
};

export class EmbedderError extends CrewhausError {
  override readonly name = "EmbedderError";
  constructor(message: string, cause?: unknown) {
    super("config", message, cause);
  }
}

/**
 * Parse an embedder model string with the same prefix grammar
 * `model-router` uses for chat models.
 *   openai/text-embedding-3-small
 *   voyage/voyage-3
 *   cohere/embed-v3
 *   gemini/gemini-embedding-001
 *   local/<model>@<base-url>
 *   mock/<anything>
 */
export function parseEmbedderModel(spec: string): ParsedEmbedderModel {
  if (typeof spec !== "string" || spec.length === 0) {
    throw new EmbedderError("embedder model must be a non-empty string");
  }
  if (spec.startsWith("openai/")) {
    return { providerId: "openai", modelId: spec.slice("openai/".length) };
  }
  if (spec.startsWith("voyage/")) {
    return { providerId: "voyage", modelId: spec.slice("voyage/".length) };
  }
  if (spec.startsWith("cohere/")) {
    return { providerId: "cohere", modelId: spec.slice("cohere/".length) };
  }
  if (spec.startsWith("gemini/")) {
    return { providerId: "gemini", modelId: spec.slice("gemini/".length) };
  }
  if (spec.startsWith("local/")) {
    const rest = spec.slice("local/".length);
    const at = rest.lastIndexOf("@");
    if (at === -1) {
      throw new EmbedderError(`local/ embedder must be local/<model>@<base-url> (got "${spec}")`);
    }
    const modelId = rest.slice(0, at);
    const baseUrl = rest.slice(at + 1);
    return { providerId: "local", modelId, baseUrl };
  }
  if (spec.startsWith("mock/")) {
    return { providerId: "mock", modelId: spec.slice("mock/".length) };
  }
  throw new EmbedderError(
    `unknown embedder prefix in "${spec}" — expected openai/, voyage/, cohere/, gemini/, local/<m>@<url>, or mock/`,
  );
}

export type EmbedOptions = {
  readonly batchSize?: number;
  readonly signal?: AbortSignal;
};

export interface Embedder {
  readonly model: string;
  readonly provider: EmbedderProviderId;
  embed(texts: ReadonlyArray<string>, opts?: EmbedOptions): Promise<number[][]>;
}

const DEFAULT_BATCH = 100;

/** Where an embedder's requests go, as a locality fence reads it. */
export type EmbedderEndpoint = FenceEndpoint & { readonly locality: "loopback" | "remote" };

const EMBEDDER_FIXED_HOSTS: Readonly<Record<string, string>> = {
  openai: "api.openai.com",
  voyage: "api.voyageai.com",
  cohere: "api.cohere.ai",
  gemini: "generativelanguage.googleapis.com",
};

/** `provider` at `url`: its host as it is fetched; none when the URL cannot be read. */
function endpointAt(provider: string, url: string): EmbedderEndpoint {
  const at: FenceEndpoint = { provider, ...endpointOfUrl(url) };
  return { ...at, locality: endpointLocality(at) };
}

/**
 * Where `model` (an embedder string) sends its requests. `mock/` runs in
 * this process and counts as loopback; a provider's own endpoint is fixed;
 * a `local/` URL or a base URL override is read for its host, and one that
 * cannot be read, or is not http(s), leaves no host, which no fence allows.
 * Pure: the proxies a request may go through are worked out when the fence is
 * checked.
 */
export function embedderEndpointOf(model: string, baseUrl?: string): EmbedderEndpoint {
  const parsed = parseEmbedderModel(model);
  if (parsed.providerId === "mock") {
    return { provider: "mock", host: "localhost", locality: "loopback" };
  }
  const url = baseUrl ?? parsed.baseUrl;
  if (url !== undefined) return endpointAt(parsed.providerId, url);
  const fixedHost = EMBEDDER_FIXED_HOSTS[parsed.providerId];
  const at: FenceEndpoint = {
    provider: parsed.providerId,
    ...(fixedHost !== undefined ? { host: fixedHost, fixed: true } : {}),
  };
  return { ...at, locality: endpointLocality(at) };
}

/**
 * Refuse a request the ambient locality fence does not allow, before it is
 * sent (`LocalityRefusedError`): its host, and the proxies it may go through
 * now. With no fence, nothing is checked.
 */
function checkFence(at: EmbedderEndpoint): void {
  const reason = requestRefusal(at);
  if (reason !== undefined) {
    throw new LocalityRefusedError(
      at.host !== undefined ? `${at.provider}:${at.host}` : at.provider,
      reason,
    );
  }
}

// ---------------------------------------------------------------------------
// Mock backend — deterministic hashed bag-of-words.
// ---------------------------------------------------------------------------

const MOCK_DIM = 256;

function hashedBow(text: string, dim: number): number[] {
  const out = new Array<number>(dim).fill(0);
  // Tokenise on word boundaries; lowercased; ASCII-only (good enough for hashed BoW).
  const tokens = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((t) => t.length > 0);
  for (const t of tokens) {
    const h = createHash("sha256").update(t).digest();
    const slot = h.readUInt32BE(0) % dim;
    const sign = (h.readUInt8(4) & 1) === 0 ? 1 : -1;
    out[slot] = (out[slot] ?? 0) + sign;
  }
  // L2-normalise so cosine similarity ≈ dot product.
  let norm = 0;
  for (const v of out) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return out;
  return out.map((v) => v / norm);
}

class MockEmbedder implements Embedder {
  readonly provider: EmbedderProviderId = "mock";
  constructor(public readonly model: string) {}
  async embed(texts: ReadonlyArray<string>): Promise<number[][]> {
    return texts.map((t) => hashedBow(t, MOCK_DIM));
  }
}

// ---------------------------------------------------------------------------
// OpenAI / OpenAI-compatible (covers OpenAI cloud + local OpenAI-shaped
// servers like Ollama, vLLM, llama.cpp).
// ---------------------------------------------------------------------------

/**
 * Normalise a baseUrl before appending `/v1/embeddings`: strip a trailing
 * slash AND a trailing `/v1` segment so both URL shapes users commonly
 * supply work (`http://localhost:11434` and `http://localhost:11434/v1`
 * both resolve to `.../v1/embeddings` — never `.../v1/v1/embeddings`).
 */
function normaliseEmbeddingsBaseUrl(baseUrl: string): string {
  let out = baseUrl;
  if (out.endsWith("/")) out = out.slice(0, -1);
  if (out.endsWith("/v1")) out = out.slice(0, -"/v1".length);
  return out;
}

class OpenAILikeEmbedder implements Embedder {
  readonly provider: EmbedderProviderId;
  private readonly baseUrl: string;
  constructor(
    provider: EmbedderProviderId,
    public readonly model: string,
    baseUrl: string,
    private readonly apiKey: string | undefined,
    /** Whether `baseUrl` is not the provider's own endpoint, for the fence. */
    private readonly custom: boolean,
  ) {
    this.provider = provider;
    this.baseUrl = normaliseEmbeddingsBaseUrl(baseUrl);
  }
  async embed(texts: ReadonlyArray<string>, opts: EmbedOptions = {}): Promise<number[][]> {
    if (texts.length === 0) return [];
    // A base URL the caller or a `local/` model gave is judged as it is fetched.
    const at = this.custom
      ? endpointAt(this.provider, this.baseUrl)
      : embedderEndpointOf(`${this.provider}/${this.model}`);
    const batchSize = opts.batchSize ?? DEFAULT_BATCH;
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      checkFence(at);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.apiKey !== undefined && this.apiKey.length > 0) {
        headers["authorization"] = `Bearer ${this.apiKey}`;
      }
      const res = await fetch(`${this.baseUrl}/v1/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: this.model, input: batch }),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new EmbedderError(
          `embedding request failed (${this.provider} ${this.model}): ${res.status} ${text}`,
        );
      }
      const json = (await res.json()) as { data: Array<{ embedding: number[] }> };
      for (const row of json.data) out.push(row.embedding);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Gemini — Google Generative Language REST API. Not OpenAI-shaped: one
// POST per text to `models/<model>:embedContent` with the API key as a
// query param, response carries `embedding.values`. The per-text loop is
// fine for the embedder's batch sizes (the API has no multi-text body on
// this endpoint shape).
// ---------------------------------------------------------------------------

const GEMINI_EMBED_BASE = "https://generativelanguage.googleapis.com/v1beta";

class GeminiEmbedder implements Embedder {
  readonly provider: EmbedderProviderId = "gemini";
  constructor(
    public readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl: string = GEMINI_EMBED_BASE,
  ) {}
  async embed(texts: ReadonlyArray<string>, opts: EmbedOptions = {}): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = [];
    const at = embedderEndpointOf(
      `gemini/${this.model}`,
      this.baseUrl === GEMINI_EMBED_BASE ? undefined : this.baseUrl,
    );
    for (const text of texts) {
      checkFence(at);
      const url = `${this.baseUrl}/models/${this.model}:embedContent?key=${encodeURIComponent(this.apiKey)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: { parts: [{ text }] } }),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new EmbedderError(
          `embedding request failed (gemini ${this.model}): ${res.status} ${body}`,
        );
      }
      const json = (await res.json()) as { embedding?: { values?: number[] } };
      const values = json.embedding?.values;
      if (!Array.isArray(values)) {
        throw new EmbedderError(
          `gemini embedding response missing embedding.values (model ${this.model})`,
        );
      }
      out.push(values);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Factory.
// ---------------------------------------------------------------------------

export type CreateEmbedderOptions = {
  readonly model: string;
  /** Override the API key; defaults to provider-specific env vars. */
  readonly apiKey?: string;
  /** For "local/" prefix; otherwise ignored. */
  readonly baseUrl?: string;
};

export function createEmbedder(opts: CreateEmbedderOptions): Embedder {
  const parsed = parseEmbedderModel(opts.model);
  switch (parsed.providerId) {
    case "mock":
      return new MockEmbedder(parsed.modelId);
    case "openai": {
      const apiKey = opts.apiKey ?? process.env["OPENAI_API_KEY"];
      if (apiKey === undefined || apiKey === "") {
        throw new EmbedderError("openai embedder requires OPENAI_API_KEY");
      }
      return new OpenAILikeEmbedder(
        "openai",
        parsed.modelId,
        opts.baseUrl ?? "https://api.openai.com",
        apiKey,
        opts.baseUrl !== undefined,
      );
    }
    case "voyage": {
      const apiKey = opts.apiKey ?? process.env["VOYAGE_API_KEY"];
      if (apiKey === undefined || apiKey === "") {
        throw new EmbedderError("voyage embedder requires VOYAGE_API_KEY");
      }
      return new OpenAILikeEmbedder(
        "voyage",
        parsed.modelId,
        opts.baseUrl ?? "https://api.voyageai.com",
        apiKey,
        opts.baseUrl !== undefined,
      );
    }
    case "cohere": {
      const apiKey = opts.apiKey ?? process.env["COHERE_API_KEY"];
      if (apiKey === undefined || apiKey === "") {
        throw new EmbedderError("cohere embedder requires COHERE_API_KEY");
      }
      // Cohere's OpenAI-compatible surface lives under /compatibility —
      // the bare host has no /v1/embeddings path (it 404s).
      return new OpenAILikeEmbedder(
        "cohere",
        parsed.modelId,
        opts.baseUrl ?? "https://api.cohere.ai/compatibility",
        apiKey,
        opts.baseUrl !== undefined,
      );
    }
    case "gemini": {
      // Empty-string env values count as unset so GOOGLE_API_KEY can take
      // over when GEMINI_API_KEY="" (common in CI matrices).
      const candidates = [
        opts.apiKey,
        process.env["GEMINI_API_KEY"],
        process.env["GOOGLE_API_KEY"],
      ];
      const apiKey = candidates.find((k) => k !== undefined && k !== "");
      if (apiKey === undefined) {
        throw new EmbedderError("gemini embedder requires GEMINI_API_KEY (or GOOGLE_API_KEY)");
      }
      return new GeminiEmbedder(parsed.modelId, apiKey, opts.baseUrl ?? GEMINI_EMBED_BASE);
    }
    case "local":
      return new OpenAILikeEmbedder(
        "local",
        parsed.modelId,
        opts.baseUrl ?? parsed.baseUrl ?? "",
        opts.apiKey,
        true,
      );
    default: {
      const exhaustive: never = parsed.providerId;
      throw new EmbedderError(`unknown provider "${exhaustive}"`);
    }
  }
}
