/**
 * `@crewhaus/run-context/hosts`: where a request goes, read without resolving
 * a name. The locality fence's shape (`LocalityFence`), the endpoint it is
 * checked against (`FenceEndpoint`), the loopback test, where a Gemini or
 * Vertex call goes (`googleEndpointOf`), the proxies a request may go through
 * (`proxiesOf`) and the check itself.
 * Pure: no `node:` import, no clock, and an environment only as an argument,
 * so the IR's data-path walk and the compile-time check read the same
 * definitions the runtime does.
 */

/**
 * Where a conversation's notes may be processed: only on this computer (a
 * loopback endpoint), or on this computer and the listed services (a provider
 * with its own fixed endpoint, by its name; any other endpoint by its host).
 */
export type LocalityFence =
  | { readonly mode: "this-computer" }
  | {
      readonly mode: "listed";
      readonly providers: readonly string[];
      readonly hosts: readonly string[];
    };

/**
 * One endpoint a model call, an embedding or a peer call would reach.
 * `provider` names the service (`anthropic`, `openai`, `groq`, `local`, …);
 * `host` is the endpoint's host when it has a URL; `fixed` is true when the
 * provider's own endpoint is used (no URL from the spec or the environment).
 * `origin` is the scheme, host and port of an endpoint with a URL, which is what
 * decides whether a proxy applies. `via` is every proxy that could read its
 * requests or answer in the host's place, as {@link proxiesOf} tells: each must
 * be allowed. A proxy that only carries an `https:` request to the host its
 * certificate names is not one, and is not listed.
 */
export type FenceEndpoint = {
  readonly provider: string;
  readonly host?: string;
  readonly fixed?: boolean;
  readonly origin?: string;
  readonly via?: readonly ProxyHop[];
};

/** One proxy of {@link proxiesOf}'s answer; no `host` when its address cannot be read. */
export type ProxyHop = { readonly host?: string };

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function ipv4Bytes(text: string): number[] | undefined {
  const m = IPV4_RE.exec(text);
  if (m === null) return undefined;
  const bytes = m.slice(1).map((part) => Number(part));
  return bytes.every((b) => b >= 0 && b <= 255) ? bytes : undefined;
}

/** The 16 bytes of an IPv6 literal, or `undefined` when it is not one. */
function ipv6Bytes(text: string): number[] | undefined {
  let rest = text;
  let tail: number[] = [];
  const lastColon = rest.lastIndexOf(":");
  if (lastColon !== -1 && rest.slice(lastColon + 1).includes(".")) {
    const v4 = ipv4Bytes(rest.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    tail = v4;
    rest = `${rest.slice(0, lastColon + 1)}0:0`;
    tail = [...tail];
  }
  const halves = rest.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string): number[] | undefined => {
    if (part === "") return [];
    const out: number[] = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return undefined;
      const n = Number.parseInt(group, 16);
      out.push(n >> 8, n & 0xff);
    }
    return out;
  };
  const head = parse(halves[0] as string);
  const back = halves.length === 2 ? parse(halves[1] as string) : [];
  if (head === undefined || back === undefined) return undefined;
  let bytes: number[];
  if (halves.length === 2) {
    const fill = 16 - head.length - back.length;
    if (fill < 0) return undefined;
    bytes = [...head, ...new Array<number>(fill).fill(0), ...back];
  } else {
    bytes = head;
  }
  if (bytes.length !== 16) return undefined;
  if (tail.length === 4) bytes.splice(12, 4, ...tail);
  return bytes;
}

/**
 * Whether `host` names this computer: the exact name `localhost`, any address
 * in `127.0.0.0/8`, or `::1` in any spelling (with or without brackets,
 * zero-padded, or as an IPv4-mapped loopback). `0.0.0.0` and `::` are never
 * loopback. No name is resolved: any other name, `localhost.` with its dot and
 * one under `.localhost` included, and anything that cannot be read, is not
 * loopback.
 */
export function isLoopbackHost(host: string): boolean {
  if (typeof host !== "string") return false;
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h === "") return false;
  if (h === "localhost") return true;
  const v4 = ipv4Bytes(h);
  if (v4 !== undefined) return v4[0] === 127;
  if (!h.includes(":")) return false;
  const v6 = ipv6Bytes(h.split("%")[0] as string);
  if (v6 === undefined) return false;
  const zeros = (from: number, to: number) => v6.slice(from, to).every((b) => b === 0);
  if (zeros(0, 15) && v6[15] === 1) return true;
  // ::ffff:127.x.y.z, an IPv4-mapped loopback.
  return zeros(0, 10) && v6[10] === 0xff && v6[11] === 0xff && v6[12] === 127;
}

/** `url` as a WHATWG URL reads it, when a request to it goes to its host over http(s). */
function requestUrl(url: string): URL | undefined {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) && parsed.hostname !== "" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The host a request to `url` reaches, or `undefined` when none can be told: a URL that does
 * not parse, or one whose scheme is not `http:` or `https:` (what follows another scheme
 * need not be a host).
 */
export function hostOfUrl(url: string): string | undefined {
  return requestUrl(url)?.hostname;
}

/**
 * The parts of a {@link FenceEndpoint} its URL decides: the host and the origin (never the
 * credentials or the path). `{}` when {@link hostOfUrl} tells no host, which every fence
 * refuses.
 */
export function endpointOfUrl(url: string): Pick<FenceEndpoint, "host" | "origin"> {
  const parsed = requestUrl(url);
  return parsed === undefined ? {} : { host: parsed.hostname, origin: parsed.origin };
}

type Environment = Readonly<Record<string, string | undefined>>;

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" ? value : undefined;
}

// ---------------------------------------------------------------------------
// The proxies a request may go through
// ---------------------------------------------------------------------------

/** The variables that name a proxy, by the scheme of the destination. */
const PROXY_NAMES = {
  "http:": ["http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"],
  "https:": ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"],
} as const;
const BYPASS_NAMES = ["no_proxy", "NO_PROXY"] as const;
/** Turns the check of certificates off. */
const CERTIFICATE_CHECK = "NODE_TLS_REJECT_UNAUTHORIZED";
/** Each adds certificate authorities to the ones the runtime trusts by itself. */
const AUTHORITY_NAMES = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_USE_SYSTEM_CA",
] as const;
/** The runtime's own options, one of which can add them too. */
const OPTION_NAMES = ["BUN_OPTIONS", "NODE_OPTIONS"] as const;
const AUTHORITY_OPTION_RE = /--use-(?:system|openssl)-ca/;

/** The variables that decide which certificates are trusted, but for the runtime's options. */
export const CERTIFICATE_VARIABLES: readonly string[] = [CERTIFICATE_CHECK, ...AUTHORITY_NAMES];

/** The variables {@link proxiesOf} reads. */
export const PROXY_VARIABLES: readonly string[] = [
  ...new Set([...PROXY_NAMES["http:"], ...PROXY_NAMES["https:"], ...BYPASS_NAMES]),
  ...CERTIFICATE_VARIABLES,
  ...OPTION_NAMES,
];

/** An environment in which a variable may have one value, or any one of several. */
export type ProxyEnvironment = Readonly<Record<string, string | readonly string[] | undefined>>;

function valuesOf(env: ProxyEnvironment, name: string): readonly string[] {
  const value = env[name];
  return value === undefined ? [] : typeof value === "string" ? [value] : value;
}

const asciiLower = (text: string): string =>
  text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** `text` without the ASCII white space at its ends. */
function trimmed(text: string): string {
  const space = (at: number): boolean => {
    const code = text.charCodeAt(at);
    return code === 32 || (code >= 9 && code <= 13);
  };
  let from = 0;
  let to = text.length;
  while (from < to && space(from)) from += 1;
  while (to > from && space(to - 1)) to -= 1;
  return text.slice(from, to);
}

/** Whether a bypass list names the host of `url` in full: `*`, the host, or `host:port`. */
function namesHost(list: string, url: URL): boolean {
  const direct = ["*", url.hostname, url.host];
  return list.split(",").some((entry) => direct.includes(asciiLower(trimmed(entry))));
}

/**
 * Whether a request to `url` is sure to skip its proxy: one of the two variables names the
 * host whatever its value is, and no list in the other leaves it out.
 */
function goesDirect(url: URL, env: ProxyEnvironment): boolean {
  const lists = BYPASS_NAMES.map((name) => valuesOf(env, name));
  return (
    lists.some((values) => values.length > 0 && values.every((list) => namesHost(list, url))) &&
    lists.flat().every((list) => list === "" || namesHost(list, url))
  );
}

/**
 * The one form a proxy's address is read in: a host with an optional port and a final `/`,
 * and before it, optionally, `http://`, `https://` or a SOCKS scheme with an optional
 * `user:password@`.
 */
const PROXY_RE =
  /^(?:(?:https?|socks(?:4a?|5h?)):\/\/(?:[^:@/\\?#]+:[^:@/\\?#]+@)?([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])|([A-Za-z0-9._-]+))(?::[0-9]+)?\/?$/;

/** The host of a proxy variable's value, or `undefined` when it is not in {@link PROXY_RE}'s form. */
function proxyHostOf(value: string): string | undefined {
  // Printable ASCII only, no space.
  if (!/^[!-~]+$/.test(value)) return undefined;
  const m = PROXY_RE.exec(value);
  const written = m?.[1] ?? m?.[2];
  if (written === undefined) return undefined;
  const host = asciiLower(written);
  // The host as written must be the host a URL reads: no other spelling of an address.
  const rest = m?.[1] !== undefined ? value.slice(value.indexOf("://") + 3) : value;
  return hostOfUrl(`http://${rest}`) === host ? host : undefined;
}

/**
 * Whether only the authorities the runtime trusts by itself vouch for a certificate: the
 * check is on, and nothing in `env` adds an authority.
 */
function certificatesDecide(env: ProxyEnvironment): boolean {
  const all = (names: readonly string[], fits: (value: string) => boolean): boolean =>
    names.every((name) => valuesOf(env, name).every(fits));
  return (
    all([CERTIFICATE_CHECK], (value) => value === "" || value === "1") &&
    all(AUTHORITY_NAMES, (value) => value === "") &&
    all(OPTION_NAMES, (value) => !AUTHORITY_OPTION_RE.test(value))
  );
}

/**
 * Whether a certificate says which machine answers a request to `url`. It does not for an
 * `http:` URL, for one whose host is this computer's own name or address, or while the
 * environment changes which certificates are trusted ({@link CERTIFICATE_VARIABLES}).
 */
function certified(url: URL, env: ProxyEnvironment): boolean {
  return url.protocol === "https:" && !isLoopbackHost(url.hostname) && certificatesDecide(env);
}

/**
 * Every proxy that may read a request to `url` under `env`, or answer it in the host's
 * place; none when the request is sure to go direct. A proxy may for an `http:` URL, and for
 * an `https:` one when the certificate does not say which machine answered: its host is this
 * computer's own name or address, the check of certificates is turned off
 * (`NODE_TLS_REJECT_UNAUTHORIZED`), or an authority is added to the ones the runtime trusts
 * by itself (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_USE_SYSTEM_CA`,
 * or a runtime option for the system's or OpenSSL's), with which a proxy may sign. Any
 * other `https:` request is read by the host it names alone: a proxy that carries it is not
 * in the answer.
 *
 * Which variable a runtime prefers, and how it reads a bypass list, differ and change, so
 * nothing here depends on that:
 *
 * - every proxy set counts: `http_proxy` and `HTTP_PROXY` (`https_proxy` and `HTTPS_PROXY`
 *   for `https:`), `all_proxy` and `ALL_PROXY`;
 * - a request is direct only when `no_proxy` or `NO_PROXY` names its host in full (`*`, the
 *   host, or `host:port`, comma-separated, in any case), and the other one does too when it
 *   is set. An entry that covers a host in another way, such as a domain or a CIDR range,
 *   does not count.
 */
export function proxiesOf(url: string, env: ProxyEnvironment): readonly ProxyHop[] {
  const to = requestUrl(url);
  if (to === undefined) return [];
  if (certified(to, env) || goesDirect(to, env)) return [];
  const names = PROXY_NAMES[to.protocol as keyof typeof PROXY_NAMES];
  const hosts = names
    .flatMap((name) => valuesOf(env, name))
    .filter((value) => value !== "")
    .map(proxyHostOf);
  return [...new Set(hosts)].map((host) => (host !== undefined ? { host } : {}));
}

/**
 * Whether every host a request to `endpoint` may pass through is this computer: its own, and
 * each proxy's.
 */
export function endpointLocality(endpoint: FenceEndpoint): "loopback" | "remote" {
  return [endpoint, ...(endpoint.via ?? [])].every(
    ({ host }) => host !== undefined && isLoopbackHost(host),
  )
    ? "loopback"
    : "remote";
}

/**
 * The URL whose proxies count for `endpoint`: its own, or for a provider's fixed endpoint an
 * `https:` one (when its host is not known, a name only `*` covers). None for an endpoint
 * that sends nothing.
 */
function proxiedUrlOf(endpoint: FenceEndpoint): string | undefined {
  if (endpoint.origin !== undefined) return endpoint.origin;
  return endpoint.fixed === true ? `https://${endpoint.host ?? "unknown.invalid"}` : undefined;
}

/**
 * `endpoint` with its proxies under `env` ({@link proxiesOf}, in place of any it carried),
 * and its `locality` with them counted.
 */
export function withProxies<T extends FenceEndpoint>(
  endpoint: T,
  env: ProxyEnvironment,
): T & { readonly locality: "loopback" | "remote" } {
  const { via: _via, ...rest } = endpoint;
  const url = proxiedUrlOf(endpoint);
  const via = url !== undefined ? proxiesOf(url, env) : [];
  const at = { ...rest, ...(via.length > 0 ? { via } : {}) } as T;
  return { ...at, locality: endpointLocality(at) };
}

// ---------------------------------------------------------------------------
// Where a Gemini or Vertex call goes
// ---------------------------------------------------------------------------

/**
 * Which client a model string is served by: Gemini's (`gemini/…`), Gemini's on Vertex AI
 * (`vertex/gemini-…`, `vertex/gemma-…`), or Claude's on Vertex AI (`vertex/claude-…`).
 */
export type GoogleFamily = "gemini" | "gemini-vertex" | "claude-vertex";

/** Where a Google-hosted call goes, and what its client is built with. */
export type GoogleEndpoint = {
  readonly mode: "gemini-api" | "vertex";
  /** An API key, or a Google Cloud project's own credentials. */
  readonly auth: "api-key" | "project";
  /** The Vertex region, when the call names one. */
  readonly region?: string;
  /** The base URL the environment names in place of the service's own. */
  readonly override?: string;
  /** The base URL the client is built with. Absent only when no host can be told. */
  readonly baseUrl?: string;
  /** The endpoint a fence checks: with no host, every fence refuses it. */
  readonly at: FenceEndpoint;
};

const VERTEX_GLOBAL_HOST = "aiplatform.googleapis.com";
const VERTEX_REGION_RE = /^[a-z0-9-]+$/;

/** The Vertex AI service host of a region. */
function vertexHostOf(region: string): string {
  if (region === "global") return VERTEX_GLOBAL_HOST;
  if (region === "us" || region === "eu") return `aiplatform.${region}.rep.googleapis.com`;
  return `${region}-aiplatform.googleapis.com`;
}

/** The Google client's own switch to Vertex AI. */
function vertexSwitch(env: Environment): boolean {
  const value = env["GOOGLE_GENAI_USE_ENTERPRISE"] ?? env["GOOGLE_GENAI_USE_VERTEXAI"];
  return value?.trim().toLowerCase() === "true";
}

/**
 * Where a `family` call goes under `env`: the mode, the region, the base URL its client is
 * built with and the endpoint a fence checks. The adapters build their clients from this
 * answer, so the value checked is the value used.
 *
 * A `gemini` call is served by Vertex AI when `GOOGLE_GENAI_USE_VERTEXAI` is `true` or `1`,
 * when there is no API key but a project and a location, or, with an API key, when
 * `GOOGLE_GENAI_USE_ENTERPRISE` (else `GOOGLE_GENAI_USE_VERTEXAI`) is `true`; else by the
 * Gemini API. `GOOGLE_GEMINI_BASE_URL` moves the Gemini API, `GOOGLE_VERTEX_BASE_URL`
 * Gemini on Vertex AI and `ANTHROPIC_VERTEX_BASE_URL` Claude on Vertex AI. A region that is
 * not lowercase letters, digits and dashes leaves no host, unless a base URL is named.
 */
export function googleEndpointOf(family: GoogleFamily, env: Environment): GoogleEndpoint {
  const answer = (
    provider: "gemini" | "vertex",
    auth: GoogleEndpoint["auth"],
    overrideName: string,
    own: { readonly host: string; readonly path: string } | undefined,
    region?: string,
  ): GoogleEndpoint => {
    const override = nonEmpty(env[overrideName]?.trim());
    const baseUrl = override ?? (own !== undefined ? `https://${own.host}${own.path}` : undefined);
    return {
      mode: provider === "gemini" ? "gemini-api" : "vertex",
      auth,
      ...(region !== undefined ? { region } : {}),
      ...(override !== undefined ? { override } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      at: {
        provider,
        ...(override !== undefined
          ? endpointOfUrl(override)
          : own !== undefined
            ? { host: own.host, fixed: true }
            : {}),
      },
    };
  };
  const onVertex = (overrideName: string, region: string, path: string): GoogleEndpoint =>
    answer(
      "vertex",
      "project",
      overrideName,
      VERTEX_REGION_RE.test(region) ? { host: vertexHostOf(region), path } : undefined,
      region,
    );
  if (family === "claude-vertex") {
    const region = env["CLOUD_ML_REGION"] ?? env["GOOGLE_CLOUD_LOCATION"] ?? "us-east5";
    return onVertex("ANTHROPIC_VERTEX_BASE_URL", region, "/v1");
  }
  const hasKey =
    nonEmpty(env["GEMINI_API_KEY"]) !== undefined || nonEmpty(env["GOOGLE_API_KEY"]) !== undefined;
  const location = nonEmpty(env["GOOGLE_CLOUD_LOCATION"]);
  const flag = env["GOOGLE_GENAI_USE_VERTEXAI"]?.toLowerCase();
  if (
    family === "gemini-vertex" ||
    flag === "true" ||
    flag === "1" ||
    (!hasKey && nonEmpty(env["GOOGLE_CLOUD_PROJECT"]) !== undefined && location !== undefined)
  ) {
    return onVertex("GOOGLE_VERTEX_BASE_URL", location ?? "us-central1", "/");
  }
  if (hasKey && vertexSwitch(env)) {
    const own = { host: VERTEX_GLOBAL_HOST, path: "/" };
    return answer("vertex", "api-key", "GOOGLE_VERTEX_BASE_URL", own);
  }
  const own = { host: "generativelanguage.googleapis.com", path: "/" };
  return answer("gemini", "api-key", "GOOGLE_GEMINI_BASE_URL", own);
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/**
 * Why `fence` refuses `endpoint`, or `undefined` when it allows it. The
 * destination is judged first: a loopback host is always allowed, and under
 * `this-computer` nothing else is. Under `listed`, a provider's own fixed
 * endpoint is allowed when the provider is listed or its host is; an endpoint
 * with a URL of its own only when its host is listed. An endpoint with no host
 * that is not a fixed provider endpoint is refused: what cannot be told is not
 * allowed. Every proxy the endpoint carries (`via`) must be allowed too:
 * on this computer, or under `listed` by its host, never by a provider's name.
 */
export function fenceRefusal(fence: LocalityFence, endpoint: FenceEndpoint): string | undefined {
  const host = endpoint.host?.toLowerCase();
  const where = host !== undefined ? `${endpoint.provider} at ${host}` : endpoint.provider;
  const listed = fence.mode === "listed" ? fence.hosts.map((h) => h.toLowerCase()) : [];
  const allowed =
    (host !== undefined && (isLoopbackHost(host) || listed.includes(host))) ||
    (fence.mode === "listed" &&
      endpoint.fixed === true &&
      fence.providers.includes(endpoint.provider));
  const outside =
    fence.mode === "this-computer"
      ? "is not on this computer"
      : "is not one of the services this conversation may use";
  if (!allowed) return `${where} ${outside}`;
  for (const hop of endpoint.via ?? []) {
    const proxy = hop.host?.toLowerCase();
    if (proxy === undefined) {
      return `${where} may be reached through a proxy whose address can't be read`;
    }
    if (!isLoopbackHost(proxy) && !listed.includes(proxy)) {
      return `${where} may be reached through the proxy ${proxy}, which ${outside}`;
    }
  }
  return undefined;
}

/**
 * The fence both `a` and `b` allow: `this-computer` when either is, else the providers and
 * hosts both list. Absent only when both are.
 */
export function intersectFences(
  a: LocalityFence | undefined,
  b: LocalityFence | undefined,
): LocalityFence | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (a.mode === "this-computer" || b.mode === "this-computer") return { mode: "this-computer" };
  const hostsOfB = new Set(b.hosts.map((h) => h.toLowerCase()));
  return {
    mode: "listed",
    providers: a.providers.filter((p) => b.providers.includes(p)),
    hosts: a.hosts.filter((h) => hostsOfB.has(h.toLowerCase())),
  };
}

/**
 * Whether `armed` allows nothing `required` does not: true when `armed` is `this-computer`,
 * or both are `listed` and each provider and host `armed` names, `required` names too.
 * An absent `armed` fence allows everything, so it covers nothing.
 */
export function fenceCovers(armed: LocalityFence | undefined, required: LocalityFence): boolean {
  if (armed === undefined) return false;
  if (armed.mode === "this-computer") return true;
  if (required.mode === "this-computer") return false;
  const hosts = new Set(required.hosts.map((h) => h.toLowerCase()));
  return (
    armed.providers.every((p) => required.providers.includes(p)) &&
    armed.hosts.every((h) => hosts.has(h.toLowerCase()))
  );
}
