/**
 * `@crewhaus/run-context/hosts`: where a request goes, read without resolving
 * a name. The locality fence's shape (`LocalityFence`), the endpoint it is
 * checked against (`FenceEndpoint`), the loopback test and the check itself.
 * Pure: no `node:` import, no clock, no environment, so the IR's data-path
 * walk and the compile-time check read the same definitions the runtime does.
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
 */
export type FenceEndpoint = {
  readonly provider: string;
  readonly host?: string;
  readonly fixed?: boolean;
};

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
 * Whether `host` names this computer: `localhost` (or a name under
 * `.localhost`), any address in `127.0.0.0/8`, or `::1` in any spelling
 * (with or without brackets, zero-padded, or as an IPv4-mapped loopback).
 * `0.0.0.0` and `::` are never loopback. No name is resolved: anything else,
 * and anything that cannot be read, is not loopback.
 */
export function isLoopbackHost(host: string): boolean {
  if (typeof host !== "string") return false;
  let h = host.trim().toLowerCase();
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h === "") return false;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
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

/** The host of `url` as a WHATWG URL reads it, or `undefined` when it does not parse. */
export function hostOfUrl(url: string): string | undefined {
  try {
    const host = new URL(url).hostname;
    return host === "" ? undefined : host;
  } catch {
    return undefined;
  }
}

/**
 * Why `fence` refuses `endpoint`, or `undefined` when it allows it. A
 * loopback host is always allowed. Under `this-computer` nothing else is.
 * Under `listed`, a provider's own fixed endpoint is allowed when the
 * provider is listed or its host is; an endpoint with a URL of its own only
 * when its host is listed. An endpoint with no host that is not a fixed
 * provider endpoint is refused: what cannot be told is not allowed.
 */
export function fenceRefusal(fence: LocalityFence, endpoint: FenceEndpoint): string | undefined {
  const host = endpoint.host?.toLowerCase();
  if (host !== undefined && isLoopbackHost(host)) return undefined;
  const where = host !== undefined ? `${endpoint.provider} at ${host}` : endpoint.provider;
  if (fence.mode === "this-computer") {
    return `${where} is not on this computer`;
  }
  const hosts = fence.hosts.map((h) => h.toLowerCase());
  if (host !== undefined && hosts.includes(host)) return undefined;
  if (endpoint.fixed === true && fence.providers.includes(endpoint.provider)) return undefined;
  return `${where} is not one of the services this conversation may use`;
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
