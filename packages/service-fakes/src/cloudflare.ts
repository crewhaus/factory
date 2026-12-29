/**
 * `fakeCloudflare`: the parts of Cloudflare's v4 API a tunnel with a public hostname takes,
 * on loopback, attached through `CloudflareDeps.apiBase`. It keeps an account: zones by name,
 * tunnels, each tunnel's configuration (a `PUT` replaces the whole of it, as the real one
 * does, and raises its version) and DNS records. Its tokens are made at run time.
 */
import { randomBytes } from "node:crypto";
import { domainToASCII } from "node:url";
import { type RecordedRequest, recordRequest } from "./record";
import { type FakeService, jsonResponse, serveLoopback } from "./serve";

export type FakeTunnel = {
  readonly id: string;
  readonly name: string;
  readonly config_src: "cloudflare" | "local";
  readonly status: string;
};

export type FakeDnsRecord = {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly content: string;
  readonly proxied: boolean;
};

export type FakeCloudflareOptions = {
  /** The zones the account has. */
  readonly zones?: readonly string[];
};

export type FakeCloudflare = FakeService & {
  /** The value for `CloudflareDeps.apiBase`. */
  readonly apiBase: string;
  /** The only token it accepts, made when it starts. */
  readonly apiToken: string;
  /** Put a tunnel in the account, with this configuration. */
  tunnel(
    name: string,
    opts?: {
      readonly config?: Readonly<Record<string, unknown>>;
      readonly configSrc?: "cloudflare" | "local";
      readonly status?: string;
    },
  ): FakeTunnel;
  tunnels(): readonly FakeTunnel[];
  /** A tunnel's whole stored configuration, and how often it was written. */
  configurationOf(tunnelId: string): { readonly version: number; readonly config: unknown };
  /** The token a tunnel's connector runs with. */
  connectorToken(tunnelId: string): string;
  /** Put a DNS record in its zone. */
  record(record: Omit<FakeDnsRecord, "id" | "proxied"> & { readonly proxied?: boolean }): void;
  records(): readonly FakeDnsRecord[];
  /** Answer 403 to requests this matches, until it is called with `undefined`. */
  refuse(match: ((method: string, path: string) => boolean) | undefined): void;
  /** Every request, in order, with its credentials gone. */
  requests(): readonly RecordedRequest[];
};

const ACCOUNT = "acct-fake";

/** A name's letter case and Unicode spelling make no other name of it, as at the real one. */
const sameName = (a: string, b: string): boolean =>
  domainToASCII(a).toLowerCase() === domainToASCII(b).toLowerCase();

/** Start a fake Cloudflare account. */
export function fakeCloudflare(opts: FakeCloudflareOptions = {}): FakeCloudflare {
  const apiToken = ["cf", "fake", randomBytes(20).toString("hex")].join("-");
  const zones = new Map((opts.zones ?? ["example.test"]).map((name, i) => [name, `zone-${i + 1}`]));
  const tunnels = new Map<string, FakeTunnel>();
  const configs = new Map<string, { version: number; config: unknown }>();
  const connectorTokens = new Map<string, string>();
  let records: readonly FakeDnsRecord[] = [];
  const seen: RecordedRequest[] = [];
  let refused: ((method: string, path: string) => boolean) | undefined;
  let ids = 0;

  const ok = (result: unknown): Response =>
    jsonResponse(200, { success: true, errors: [], messages: [], result });
  const fail = (status: number, code: number, message: string): Response =>
    jsonResponse(status, {
      success: false,
      errors: [{ code, message }],
      messages: [],
      result: null,
    });
  const newId = (kind: string): string => `${kind}-${++ids}-${randomBytes(4).toString("hex")}`;

  const add: FakeCloudflare["tunnel"] = (name, o = {}) => {
    const tunnel: FakeTunnel = {
      id: newId("tunnel"),
      name,
      config_src: o.configSrc ?? "cloudflare",
      status: o.status ?? "inactive",
    };
    tunnels.set(tunnel.id, tunnel);
    configs.set(tunnel.id, { version: 0, config: o.config ?? {} });
    connectorTokens.set(tunnel.id, ["connector", randomBytes(20).toString("hex")].join("."));
    return tunnel;
  };

  const tunnelRoute = (method: string, path: string[], query: URLSearchParams, sent: Sent) => {
    const [id, what] = path;
    if (id === undefined) {
      if (method === "GET") {
        const name = query.get("name");
        return ok([...tunnels.values()].filter((t) => name === null || t.name === name));
      }
      if (method !== "POST") return undefined;
      // Left out, the field defaults to "local", as the real one does.
      const configSrc = sent["config_src"] === "cloudflare" ? "cloudflare" : "local";
      return ok(add(String(sent["name"]), { configSrc }));
    }
    const config = configs.get(id);
    if (config === undefined) return fail(404, 1003, "Tunnel not found");
    if (what === "token" && method === "GET") return ok(connectorTokens.get(id));
    if (what !== "configurations") return undefined;
    if (method === "PUT") {
      config.version += 1;
      config.config = sent["config"];
    } else if (method !== "GET") return undefined;
    return ok({ tunnel_id: id, version: config.version, config: config.config });
  };

  const dnsRoute = (method: string, id: string | undefined, query: URLSearchParams, sent: Sent) => {
    if (method === "GET") {
      const [name, type] = [query.get("name"), query.get("type")];
      return ok(
        records.filter(
          (r) => (name === null || sameName(r.name, name)) && (type === null || r.type === type),
        ),
      );
    }
    const written = { ...sent } as unknown as Omit<FakeDnsRecord, "id">;
    if (method === "POST") {
      if (records.some((r) => sameName(r.name, written.name))) {
        return fail(400, 81053, "A record with that host already exists.");
      }
      const made = { ...written, id: newId("record") };
      records = [...records, made];
      return ok(made);
    }
    const held = records.find((r) => r.id === id);
    if (method !== "PATCH" || held === undefined) return undefined;
    const after = { ...held, ...written };
    records = records.map((r) => (r === held ? after : r));
    return ok(after);
  };

  const server = serveLoopback(async (req) => {
    const { recorded, parsed } = await recordRequest(req);
    seen.push(recorded);
    const url = new URL(req.url);
    if (req.headers.get("authorization") !== `Bearer ${apiToken}`) {
      return fail(401, 1000, "Invalid API Token");
    }
    if (refused?.(req.method, url.pathname) === true) return fail(403, 10000, "Not allowed");
    const sent = (parsed ?? {}) as Sent;
    const [top, a, b, ...rest] = url.pathname
      .split("/")
      .filter((s) => s !== "")
      .slice(2);
    let answer: Response | undefined;
    if (top === "user" && a === "tokens" && b === "verify") {
      answer = ok({ id: "token-id", status: "active" });
    } else if (top === "zones" && a === undefined) {
      const name = url.searchParams.get("name") ?? "";
      const id = zones.get(name);
      answer = ok(id === undefined ? [] : [{ id, name, account: { id: ACCOUNT } }]);
    } else if (top === "zones" && b === "dns_records" && [...zones.values()].includes(a ?? "")) {
      answer = dnsRoute(req.method, rest[0], url.searchParams, sent);
    } else if (top === "accounts" && a === ACCOUNT && b === "cfd_tunnel") {
      answer = tunnelRoute(req.method, rest, url.searchParams, sent);
    }
    return answer ?? fail(404, 7003, "Could not route the request");
  });

  const url = `http://127.0.0.1:${server.port}`;
  return {
    url,
    port: server.port as number,
    apiBase: `${url}/client/v4`,
    apiToken,
    tunnel: add,
    tunnels: () => [...tunnels.values()],
    configurationOf: (id) => {
      const config = configs.get(id);
      if (config === undefined) throw new Error(`no tunnel ${id}`);
      return { ...config };
    },
    connectorToken: (id) => {
      const token = connectorTokens.get(id);
      if (token === undefined) throw new Error(`no tunnel ${id}`);
      return token;
    },
    record: (record) => {
      records = [...records, { proxied: true, ...record, id: newId("record") }];
    },
    records: () => records,
    refuse: (match) => {
      refused = match;
    },
    requests: () => [...seen],
    stop: async () => {
      await server.stop();
    },
  };
}

type Sent = Readonly<Record<string, unknown>>;
