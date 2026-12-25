/**
 * Locality: where a model call would go, and the fence a conversation that
 * uses a person's profile notes arms (`RunScope.locality` in run-context).
 *
 * `resolveModel` checks the ambient fence before it hands out an adapter, and
 * every adapter it hands out checks the fence again each time a request is
 * made, so an adapter resolved before the fence was armed (or outside it)
 * never sends a request the fence refuses. With no fence the wrapper forwards
 * every property and call unchanged.
 */
import type { ProviderAdapter } from "@crewhaus/adapter-anthropic";
import { LocalityRefusedError } from "@crewhaus/errors";
import {
  type FenceEndpoint,
  type LocalityFence,
  currentLocality,
  endpointLocality,
  endpointOfUrl,
  fenceRefusal,
  googleEndpointOf,
  proxyVariablesInEffect,
  requestRefusal,
  withProxies,
} from "@crewhaus/run-context";
import type { ParsedModelString } from "./parse.js";
import { parseModelString } from "./parse.js";

/** Where a model string's requests go, as the fence and the data path read it. */
export type ModelEndpoint = FenceEndpoint & {
  readonly locality: "loopback" | "remote";
};

type Environment = Readonly<Record<string, string | undefined>>;

function endpoint(at: FenceEndpoint): ModelEndpoint {
  return { ...at, locality: endpointLocality(at) };
}

/** `provider` at a URL the model string or the environment names; no host when there is none. */
function atUrl(provider: string, url: string | undefined): ModelEndpoint {
  return endpoint({ provider, ...(url !== undefined ? endpointOfUrl(url) : {}) });
}

/** `provider` at its own endpoint, or at `override` when the environment names one. */
function ownOr(provider: string, host: string, override: string | undefined): ModelEndpoint {
  return override !== undefined
    ? atUrl(provider, override)
    : endpoint({ provider, host, fixed: true });
}

/**
 * Where a client built from `env` for `parsed` sends its requests, with no proxy counted:
 * a proxy is the request's, worked out each time the fence is checked.
 */
export function builtEndpointOf(parsed: ParsedModelString, env: Environment): ModelEndpoint {
  const overridden = (name: string): string | undefined => {
    const value = env[name];
    return value !== undefined && value !== "" ? value : undefined;
  };
  switch (parsed.providerId) {
    case "anthropic":
      return parsed.vertex === true
        ? endpoint(googleEndpointOf("claude-vertex", env).at)
        : ownOr("anthropic", "api.anthropic.com", overridden("ANTHROPIC_BASE_URL"));
    case "openai": {
      if (parsed.azure !== undefined) return atUrl("azure", overridden("AZURE_OPENAI_ENDPOINT"));
      if (parsed.localUrl === true) return atUrl("local", parsed.baseUrl);
      if (parsed.hostId !== undefined) {
        return { ...atUrl(parsed.hostId, parsed.baseUrl), fixed: true };
      }
      return ownOr("openai", "api.openai.com", overridden("OPENAI_BASE_URL"));
    }
    case "gemini":
      return endpoint(
        googleEndpointOf(parsed.vertex === true ? "gemini-vertex" : "gemini", env).at,
      );
    case "bedrock":
      return atUrl(
        "bedrock",
        overridden("AWS_ENDPOINT_URL_BEDROCK_RUNTIME") ?? overridden("AWS_ENDPOINT_URL"),
      );
  }
}

/**
 * Where `model` (a model string, or its parse) sends requests: the provider that serves it,
 * the host it reaches, and the proxies its requests may go through. Read from the model
 * string and these variables of `env`, the environment its client is built from:
 *
 * - `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` and `AZURE_OPENAI_ENDPOINT`;
 * - for Gemini and Vertex AI, those `googleEndpointOf` reads: the mode
 *   (`GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_GENAI_USE_ENTERPRISE`, `GEMINI_API_KEY`,
 *   `GOOGLE_API_KEY`, `GOOGLE_CLOUD_PROJECT`), the region (`GOOGLE_CLOUD_LOCATION`,
 *   `CLOUD_ML_REGION`) and the base URL (`GOOGLE_GEMINI_BASE_URL`,
 *   `GOOGLE_VERTEX_BASE_URL`, `ANTHROPIC_VERTEX_BASE_URL`);
 * - `AWS_ENDPOINT_URL_BEDROCK_RUNTIME`, else `AWS_ENDPOINT_URL`;
 * - the proxy variables (`PROXY_VARIABLES`). With no `env` given, these are the ones in
 *   effect for the next request (`proxyVariablesInEffect`).
 *
 * A URL that cannot be read, or is not http(s), leaves no host, which no fence allows.
 * Bedrock's endpoint can also come from the AWS shared config, which is not read here, so
 * without an override it has no host a fence can check, and a fence refuses it. No name is
 * resolved.
 */
export function modelEndpointOf(
  model: string | ParsedModelString,
  env?: Environment,
): ModelEndpoint {
  const parsed = typeof model === "string" ? parseModelString(model) : model;
  return withProxies(builtEndpointOf(parsed, env ?? process.env), env ?? proxyVariablesInEffect());
}

/** Why `fence` refuses `modelString`, or `undefined` when it may be called. */
export function localityRefusal(
  modelString: string,
  fence: LocalityFence | undefined = currentLocality(),
  env?: Environment,
): string | undefined {
  if (fence === undefined) return undefined;
  return fenceRefusal(fence, modelEndpointOf(modelString, env));
}

function refusedError(at: ModelEndpoint, reason: string): LocalityRefusedError {
  return new LocalityRefusedError(
    at.host !== undefined ? `${at.provider}:${at.host}` : at.provider,
    reason,
  );
}

/** The error of a request to `at` the ambient fence refuses now, or `undefined`. */
function refusalNow(at: ModelEndpoint): LocalityRefusedError | undefined {
  const reason = requestRefusal(at);
  return reason !== undefined ? refusedError(at, reason) : undefined;
}

/** Throw when the ambient fence refuses `at`, or a proxy a request to it may go through now. */
export function assertFenceAllows(at: ModelEndpoint): void {
  const refused = refusalNow(at);
  if (refused !== undefined) throw refused;
}

/** The adapter methods that send nothing: they are forwarded without a check. */
const PURE_METHODS: ReadonlySet<PropertyKey> = new Set(["estimateTokens", "effectiveParams"]);

/** A stream that fails with `error` on its first read, having sent nothing. */
function refusedStream(error: LocalityRefusedError): AsyncIterable<never> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(error),
    }),
  };
}

/**
 * `adapter`, with every method that can send a request checking the ambient
 * fence at the moment it is called, the proxies the request may go through then
 * included. A refused `stream` returns a stream that
 * fails with {@link LocalityRefusedError} before anything is sent; any other
 * refused method throws it. Every other property, and every call the fence
 * allows (or made with no fence), is forwarded as it is.
 */
export function fencedAdapter(adapter: ProviderAdapter, at: ModelEndpoint): ProviderAdapter {
  // One wrapper per adapter and endpoint, so a cached adapter resolves to the
  // same object every time (callers compare adapters by identity).
  const key = [at.provider, at.host ?? "", at.fixed === true ? 1 : 0, at.origin ?? ""].join(
    "\u0000",
  );
  let byEndpoint = WRAPPED.get(adapter);
  const known = byEndpoint?.get(key);
  if (known !== undefined) return known;
  const wrapped = wrap(adapter, at);
  if (byEndpoint === undefined) {
    byEndpoint = new Map();
    WRAPPED.set(adapter, byEndpoint);
  }
  byEndpoint.set(key, wrapped);
  return wrapped;
}

const WRAPPED = new WeakMap<ProviderAdapter, Map<string, ProviderAdapter>>();

function wrap(adapter: ProviderAdapter, at: ModelEndpoint): ProviderAdapter {
  return new Proxy(adapter, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || PURE_METHODS.has(prop)) return value;
      return function fenced(this: unknown, ...args: unknown[]) {
        const error = refusalNow(at);
        if (error !== undefined) {
          if (prop === "stream") return refusedStream(error);
          throw error;
        }
        return (value as (...a: unknown[]) => unknown).apply(
          this === receiver ? target : this,
          args,
        );
      };
    },
  });
}
