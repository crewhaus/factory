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
  fenceRefusal,
  hostOfUrl,
  isLoopbackHost,
} from "@crewhaus/run-context";
import type { ParsedModelString } from "./parse.js";
import { parseModelString } from "./parse.js";

/** Where a model string's requests go, as the fence and the data path read it. */
export type ModelEndpoint = FenceEndpoint & {
  readonly locality: "loopback" | "remote";
};

/** The fixed host each provider's own endpoint has, when the environment names no other. */
const FIXED_HOSTS = {
  anthropic: "api.anthropic.com",
  vertex: "aiplatform.googleapis.com",
  openai: "api.openai.com",
  gemini: "generativelanguage.googleapis.com",
} as const;

function endpoint(provider: string, host: string | undefined, fixed: boolean): ModelEndpoint {
  return {
    provider,
    ...(host !== undefined ? { host } : {}),
    ...(fixed ? { fixed: true } : {}),
    locality: host !== undefined && isLoopbackHost(host) ? "loopback" : "remote",
  };
}

/**
 * Where `parsed` (a model string, or its parse) sends requests: the provider
 * that serves it and the host it reaches. Every endpoint override in the
 * environment that a provider's client reads is read here, since it moves the
 * requests: `ANTHROPIC_BASE_URL`, `ANTHROPIC_VERTEX_BASE_URL`,
 * `OPENAI_BASE_URL`, `AZURE_OPENAI_ENDPOINT`, `GOOGLE_GEMINI_BASE_URL`,
 * `GOOGLE_VERTEX_BASE_URL`, `AWS_ENDPOINT_URL_BEDROCK_RUNTIME` and
 * `AWS_ENDPOINT_URL`. A URL that cannot be read leaves no host, which no fence
 * allows. Bedrock's endpoint can also come from the AWS shared config, which is
 * not read here, so without an override it has no host a fence can check, and
 * a fence refuses it. Pure: no name is resolved.
 */
export function modelEndpointOf(
  model: string | ParsedModelString,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ModelEndpoint {
  const parsed = typeof model === "string" ? parseModelString(model) : model;
  const overridden = (name: string): string | undefined => {
    const value = env[name];
    return value !== undefined && value !== "" ? value : undefined;
  };
  switch (parsed.providerId) {
    case "anthropic": {
      if (parsed.vertex === true) {
        const base = overridden("ANTHROPIC_VERTEX_BASE_URL");
        return base !== undefined
          ? endpoint("vertex", hostOfUrl(base), false)
          : endpoint("vertex", FIXED_HOSTS.vertex, true);
      }
      const base = overridden("ANTHROPIC_BASE_URL");
      return base !== undefined
        ? endpoint("anthropic", hostOfUrl(base), false)
        : endpoint("anthropic", FIXED_HOSTS.anthropic, true);
    }
    case "openai": {
      if (parsed.azure !== undefined) {
        const base = overridden("AZURE_OPENAI_ENDPOINT");
        return endpoint("azure", base !== undefined ? hostOfUrl(base) : undefined, false);
      }
      if (parsed.localUrl === true) {
        return endpoint(
          "local",
          parsed.baseUrl !== undefined ? hostOfUrl(parsed.baseUrl) : undefined,
          false,
        );
      }
      if (parsed.hostId !== undefined) {
        return endpoint(
          parsed.hostId,
          parsed.baseUrl !== undefined ? hostOfUrl(parsed.baseUrl) : undefined,
          true,
        );
      }
      const base = overridden("OPENAI_BASE_URL");
      return base !== undefined
        ? endpoint("openai", hostOfUrl(base), false)
        : endpoint("openai", FIXED_HOSTS.openai, true);
    }
    case "gemini": {
      if (parsed.vertex === true) {
        const base = overridden("GOOGLE_VERTEX_BASE_URL");
        return base !== undefined
          ? endpoint("vertex", hostOfUrl(base), false)
          : endpoint("vertex", FIXED_HOSTS.vertex, true);
      }
      const base = overridden("GOOGLE_GEMINI_BASE_URL");
      return base !== undefined
        ? endpoint("gemini", hostOfUrl(base), false)
        : endpoint("gemini", FIXED_HOSTS.gemini, true);
    }
    case "bedrock": {
      const base = overridden("AWS_ENDPOINT_URL_BEDROCK_RUNTIME") ?? overridden("AWS_ENDPOINT_URL");
      return endpoint("bedrock", base !== undefined ? hostOfUrl(base) : undefined, false);
    }
  }
}

/** Why `fence` refuses `modelString`, or `undefined` when it may be called. */
export function localityRefusal(
  modelString: string,
  fence: LocalityFence | undefined = currentLocality(),
  env: Readonly<Record<string, string | undefined>> = process.env,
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

/** Throw when the ambient fence refuses `at`. */
export function assertFenceAllows(at: ModelEndpoint): void {
  const fence = currentLocality();
  if (fence === undefined) return;
  const reason = fenceRefusal(fence, at);
  if (reason !== undefined) throw refusedError(at, reason);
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
 * fence at the moment it is called. A refused `stream` returns a stream that
 * fails with {@link LocalityRefusedError} before anything is sent; any other
 * refused method throws it. Every other property, and every call the fence
 * allows (or made with no fence), is forwarded as it is.
 */
export function fencedAdapter(adapter: ProviderAdapter, at: ModelEndpoint): ProviderAdapter {
  // One wrapper per adapter and endpoint, so a cached adapter resolves to the
  // same object every time (callers compare adapters by identity).
  const key = `${at.provider}\u0000${at.host ?? ""}\u0000${at.fixed === true ? 1 : 0}`;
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
        const fence = currentLocality();
        const reason = fence === undefined ? undefined : fenceRefusal(fence, at);
        if (reason !== undefined) {
          const error = refusedError(at, reason);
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
