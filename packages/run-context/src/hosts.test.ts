/**
 * Where a request goes: the loopback test, a URL's host, a Gemini or Vertex call's endpoint,
 * the proxies of a request (compared with where Bun itself sends it), and the fence's answer.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import {
  CERTIFICATE_VARIABLES,
  type FenceEndpoint,
  type GoogleFamily,
  type LocalityFence,
  PROXY_VARIABLES,
  endpointLocality,
  endpointOfUrl,
  fenceRefusal,
  googleEndpointOf,
  hostOfUrl,
  isLoopbackHost,
  proxiesOf,
  withProxies,
} from "./hosts";

const HERE: LocalityFence = { mode: "this-computer" };
const listed = (providers: string[], hosts: string[] = []): LocalityFence => ({
  mode: "listed",
  providers,
  hosts,
});

describe("isLoopbackHost", () => {
  test("localhost, 127.0.0.0/8 and ::1 in its spellings, and nothing else", () => {
    const loopback = [
      "localhost",
      "LOCALHOST",
      "127.0.0.1",
      "127.9.8.7",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
    ];
    for (const host of loopback) expect([host, isLoopbackHost(host)]).toEqual([host, true]);
    const remote = [
      // The dotted form is a name of its own, which a resolver answers.
      "localhost.",
      "collector.localhost",
      "a.b.localhost",
      "collector.localhost.",
      ".localhost",
      "localhost.example",
      "0.0.0.0",
      "::",
      "128.0.0.1",
      "127.0.0.1.example",
      "",
    ];
    for (const host of remote) expect([host, isLoopbackHost(host)]).toEqual([host, false]);
  });
});

describe("the host of a URL", () => {
  test("an http or https URL names its host and origin", () => {
    expect(endpointOfUrl("HTTP://user:word@LOCALHOST:9/v1?q#h")).toEqual({
      host: "localhost",
      origin: "http://localhost:9",
    });
    expect(endpointOfUrl("https://api.example/v1")).toEqual({
      host: "api.example",
      origin: "https://api.example",
    });
    // The URL reader drops the dot of an address, and keeps the dot of a name.
    expect(hostOfUrl("http://127.0.0.1.:9")).toBe("127.0.0.1");
    expect(fenceRefusal(HERE, { provider: "local", ...endpointOfUrl("http://localhost.") })).toBe(
      "local at localhost. is not on this computer",
    );
  });
  test("a URL of any other scheme leaves no host, so every fence refuses it", () => {
    for (const url of [
      "s3://localhost/v1",
      "S3://127.0.0.1/v1",
      "ws://localhost",
      "wss://localhost",
      "ftp://localhost",
      "foo://localhost",
      "blob:http://localhost/x",
      "localhost:11434",
      "not a url",
      "",
    ]) {
      expect([url, hostOfUrl(url)]).toEqual([url, undefined]);
      const at = { provider: "local", ...endpointOfUrl(url) };
      expect(at).toEqual({ provider: "local" });
      for (const fence of [HERE, listed(["local"], ["localhost"])]) {
        expect(fenceRefusal(fence, at)).toBeDefined();
      }
    }
    expect(googleEndpointOf("gemini", { GOOGLE_GEMINI_BASE_URL: "s3://localhost" }).at).toEqual({
      provider: "gemini",
    });
  });
});

describe("googleEndpointOf", () => {
  const PROJECT = { GOOGLE_CLOUD_PROJECT: "p" };
  const KEY = { GEMINI_API_KEY: "k" };
  const API = "https://generativelanguage.googleapis.com/";
  const GLOBAL = "https://aiplatform.googleapis.com/";
  const CENTRAL = "https://us-central1-aiplatform.googleapis.com/";
  type Row = readonly [
    label: string,
    family: GoogleFamily,
    env: Record<string, string>,
    want: { mode: string; auth: string; region?: string; baseUrl: string; fixed?: false },
  ];
  const vertex = (region: string, baseUrl: string) => ({
    mode: "vertex",
    auth: "project",
    region,
    baseUrl,
  });
  const gemini = { mode: "gemini-api", auth: "api-key", baseUrl: API };
  const express = { mode: "vertex", auth: "api-key", baseUrl: GLOBAL };
  const ROWS: readonly Row[] = [
    ["key only", "gemini", KEY, gemini],
    ["the other key name", "gemini", { GOOGLE_API_KEY: "k" }, gemini],
    ["nothing set", "gemini", {}, gemini],
    ["flag true", "gemini", { GOOGLE_GENAI_USE_VERTEXAI: "TRUE" }, vertex("us-central1", CENTRAL)],
    ["flag 1", "gemini", { GOOGLE_GENAI_USE_VERTEXAI: "1" }, vertex("us-central1", CENTRAL)],
    [
      "flag with a key",
      "gemini",
      { ...KEY, GOOGLE_GENAI_USE_VERTEXAI: "true" },
      vertex("us-central1", CENTRAL),
    ],
    ["flag false", "gemini", { ...KEY, GOOGLE_GENAI_USE_VERTEXAI: "false" }, gemini],
    [
      "project and location, no key",
      "gemini",
      { ...PROJECT, GOOGLE_CLOUD_LOCATION: "europe-west1" },
      vertex("europe-west1", "https://europe-west1-aiplatform.googleapis.com/"),
    ],
    [
      "project and location, with a key",
      "gemini",
      { ...KEY, ...PROJECT, GOOGLE_CLOUD_LOCATION: "europe-west1" },
      gemini,
    ],
    ["project alone", "gemini", PROJECT, gemini],
    ["enterprise with a key", "gemini", { ...KEY, GOOGLE_GENAI_USE_ENTERPRISE: " True " }, express],
    ["enterprise without a key", "gemini", { GOOGLE_GENAI_USE_ENTERPRISE: "true" }, gemini],
    [
      "the spaced flag with a key",
      "gemini",
      { ...KEY, GOOGLE_GENAI_USE_VERTEXAI: " true " },
      express,
    ],
    [
      "an empty enterprise decides alone",
      "gemini",
      { ...KEY, GOOGLE_GENAI_USE_ENTERPRISE: "", GOOGLE_GENAI_USE_VERTEXAI: " true " },
      gemini,
    ],
    [
      "the Gemini API's override",
      "gemini",
      {
        ...KEY,
        GOOGLE_GEMINI_BASE_URL: " https://g.example/v ",
        GOOGLE_VERTEX_BASE_URL: "https://v.example",
      },
      { ...gemini, baseUrl: "https://g.example/v", fixed: false },
    ],
    ["a blank override", "gemini", { ...KEY, GOOGLE_GEMINI_BASE_URL: "  " }, gemini],
    [
      "Vertex's override, under the flag",
      "gemini",
      {
        GOOGLE_GENAI_USE_VERTEXAI: "true",
        GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:1",
        GOOGLE_VERTEX_BASE_URL: "https://v.example",
      },
      { ...vertex("us-central1", "https://v.example"), fixed: false },
    ],
    [
      "Vertex's override, with enterprise and a key",
      "gemini",
      { ...KEY, GOOGLE_GENAI_USE_ENTERPRISE: "true", GOOGLE_VERTEX_BASE_URL: "https://v.example" },
      { ...express, baseUrl: "https://v.example", fixed: false },
    ],
    ["vertex/gemini", "gemini-vertex", KEY, vertex("us-central1", CENTRAL)],
    [
      "vertex/gemini, global",
      "gemini-vertex",
      { GOOGLE_CLOUD_LOCATION: "global" },
      vertex("global", GLOBAL),
    ],
    [
      "vertex/gemini, eu",
      "gemini-vertex",
      { GOOGLE_CLOUD_LOCATION: "eu" },
      vertex("eu", "https://aiplatform.eu.rep.googleapis.com/"),
    ],
    [
      "vertex/gemini, Claude's override set",
      "gemini-vertex",
      { ANTHROPIC_VERTEX_BASE_URL: "https://c.example" },
      vertex("us-central1", CENTRAL),
    ],
    [
      "vertex/claude",
      "claude-vertex",
      { GOOGLE_VERTEX_BASE_URL: "https://v.example" },
      vertex("us-east5", "https://us-east5-aiplatform.googleapis.com/v1"),
    ],
    [
      "vertex/claude, its region before Google's",
      "claude-vertex",
      { CLOUD_ML_REGION: "us", GOOGLE_CLOUD_LOCATION: "eu" },
      vertex("us", "https://aiplatform.us.rep.googleapis.com/v1"),
    ],
    [
      "vertex/claude, Google's region",
      "claude-vertex",
      { GOOGLE_CLOUD_LOCATION: "global" },
      vertex("global", "https://aiplatform.googleapis.com/v1"),
    ],
    [
      "vertex/claude's override, whatever the region is",
      "claude-vertex",
      { CLOUD_ML_REGION: "x/y", ANTHROPIC_VERTEX_BASE_URL: "https://c.example/v1" },
      { ...vertex("x/y", "https://c.example/v1"), fixed: false },
    ],
  ];
  for (const [label, family, env, want] of ROWS) {
    test(label, () => {
      const { fixed, ...built } = want;
      const { at, override, ...got } = googleEndpointOf(family, env);
      expect(got as unknown).toEqual(built);
      expect(override !== undefined).toBe(fixed === false);
      expect(at).toEqual({
        provider: want.mode === "vertex" ? "vertex" : "gemini",
        host: new URL(want.baseUrl).hostname,
        ...(fixed === false ? { origin: new URL(want.baseUrl).origin } : { fixed: true }),
      });
    });
  }

  test("a region that is not one leaves no host, so every fence refuses it", () => {
    for (const region of ["collector.example/x", "US-EAST5", "us east", "a.b", ""]) {
      const claude = googleEndpointOf("claude-vertex", { CLOUD_ML_REGION: region });
      expect(claude.at).toEqual({ provider: "vertex" });
      expect(claude.baseUrl).toBeUndefined();
      expect(fenceRefusal(HERE, claude.at)).toBeDefined();
      expect(fenceRefusal(listed(["vertex"]), claude.at)).toBeDefined();
      if (region === "") continue; // An empty Google location is no location.
      expect(googleEndpointOf("gemini-vertex", { GOOGLE_CLOUD_LOCATION: region }).at).toEqual({
        provider: "vertex",
      });
    }
  });

  test("an override keeps its origin, without credentials or path", () => {
    const at = googleEndpointOf("gemini", {
      ...KEY,
      GOOGLE_GEMINI_BASE_URL: "http://user:word@127.0.0.1:9/v1",
    }).at;
    expect(at).toEqual({
      provider: "gemini",
      host: "127.0.0.1",
      origin: "http://127.0.0.1:9",
    });
  });
});

describe("fenceRefusal with a proxy", () => {
  /** An endpoint at `host`, with each proxy it may go through (`null`: one that can't be read). */
  const at = (host: string, ...proxies: (string | null)[]): FenceEndpoint => ({
    provider: "local",
    host,
    ...(proxies.length > 0 ? { via: proxies.map((p) => (p === null ? {} : { host: p })) } : {}),
  });
  test("under this-computer, the destination and every proxy must be here", () => {
    expect(fenceRefusal(HERE, at("localhost", "127.0.0.1"))).toBeUndefined();
    expect(fenceRefusal(HERE, at("localhost", "127.0.0.1", "[::1]"))).toBeUndefined();
    expect(fenceRefusal(HERE, at("localhost", "proxy.example"))).toContain("proxy.example");
    expect(fenceRefusal(HERE, at("localhost", "127.0.0.1", "proxy.example"))).toContain(
      "proxy.example",
    );
    expect(fenceRefusal(HERE, at("gpu.lan", "127.0.0.1"))).toBe(
      "local at gpu.lan is not on this computer",
    );
    expect(fenceRefusal(HERE, at("gpu.lan", "proxy.example"))).toContain("gpu.lan");
  });
  test("under listed, each is on this computer or listed by its host", () => {
    const fence = listed([], ["gpu.lan", "Proxy.example"]);
    expect(fenceRefusal(fence, at("gpu.lan", "proxy.example"))).toBeUndefined();
    expect(fenceRefusal(fence, at("localhost", "proxy.example"))).toBeUndefined();
    expect(fenceRefusal(fence, at("gpu.lan", "localhost"))).toBeUndefined();
    expect(fenceRefusal(fence, at("gpu.lan", "other.example"))).toContain(
      "the proxy other.example",
    );
    expect(fenceRefusal(fence, at("localhost", "proxy.example", "other.example"))).toContain(
      "other.example",
    );
    // An unlisted destination is refused for itself, wherever the proxy is.
    expect(fenceRefusal(fence, at("elsewhere.example", "127.0.0.1"))).toBe(
      "local at elsewhere.example is not one of the services this conversation may use",
    );
  });
  test("a service's name never covers a proxy, and an unreadable proxy is always refused", () => {
    const own: FenceEndpoint = { provider: "acme", host: "acme.example", fixed: true };
    expect(fenceRefusal(listed(["acme"]), own)).toBeUndefined();
    expect(fenceRefusal(listed(["acme"]), { ...own, via: [{ host: "p.example" }] })).toContain(
      "p.example",
    );
    for (const fence of [HERE, listed(["local"], ["localhost"])]) {
      expect(fenceRefusal(fence, at("localhost", null))).toContain("can't be read");
    }
  });
  test("an endpoint is on this computer only when every proxy is too", () => {
    expect(endpointLocality(at("localhost"))).toBe("loopback");
    expect(endpointLocality(at("localhost", "127.0.0.1"))).toBe("loopback");
    expect(endpointLocality(at("localhost", "127.0.0.1", "p.example"))).toBe("remote");
    expect(endpointLocality(at("localhost", null))).toBe("remote");
    expect(endpointLocality(at("p.example", "localhost"))).toBe("remote");
  });
  test("withProxies replaces the proxies an endpoint carried", () => {
    const base = {
      provider: "local",
      ...endpointOfUrl("http://localhost:9/v1"),
      via: [{ host: "old.example" }],
    };
    expect(withProxies(base, {})).toEqual({
      provider: "local",
      host: "localhost",
      origin: "http://localhost:9",
      locality: "loopback",
    });
    expect(withProxies(base, { http_proxy: "p.example:3128" })).toMatchObject({
      via: [{ host: "p.example" }],
      locality: "remote",
    });
  });
});

describe("proxiesOf", () => {
  const P = "http://p.example:3128";
  const HTTPS = { https_proxy: P, HTTPS_PROXY: "http://q.example" };

  test("an https destination on this computer has a proxy; any other is known by its certificate", () => {
    for (const host of ["localhost", "127.0.0.1:8443", "[::1]:8443"]) {
      expect(proxiesOf(`https://${host}/v1`, HTTPS)).toEqual([
        { host: "p.example" },
        { host: "q.example" },
      ]);
      expect(proxiesOf(`https://${host}/v1`, { http_proxy: P, HTTP_PROXY: P })).toEqual([]);
      expect(proxiesOf(`https://${host}/v1`, { ...HTTPS, NO_PROXY: "*" })).toEqual([]);
    }
    expect(proxiesOf("https://api.example/v1", HTTPS)).toEqual([]);
    expect(proxiesOf("s3://localhost/v1", { ...HTTPS, http_proxy: P })).toEqual([]);
  });

  test("with the certificate check off, every https destination has a proxy", () => {
    const own: FenceEndpoint = { provider: "acme", host: "acme.example", fixed: true };
    const unnamed: FenceEndpoint = { provider: "acme", fixed: true };
    for (const value of ["0", "false", " 0"]) {
      const env = { ...HTTPS, NODE_TLS_REJECT_UNAUTHORIZED: value };
      expect(proxiesOf("https://api.example/v1", env)).toHaveLength(2);
      // A provider's own endpoint is one too, whether its host is known or not.
      expect(withProxies(own, env).via).toHaveLength(2);
      expect(withProxies(own, { ...env, NO_PROXY: "acme.example" }).via).toBeUndefined();
      expect(withProxies(unnamed, env).via).toHaveLength(2);
      expect(withProxies(unnamed, { ...env, NO_PROXY: "acme.example" }).via).toHaveLength(2);
      expect(withProxies(unnamed, { ...env, NO_PROXY: "*" }).via).toBeUndefined();
    }
    for (const value of ["", "1"]) {
      const env = { ...HTTPS, NODE_TLS_REJECT_UNAUTHORIZED: value };
      expect(proxiesOf("https://api.example/v1", env)).toEqual([]);
      expect(withProxies(own, env).via).toBeUndefined();
    }
    // What sends nothing has none.
    const env = { ...HTTPS, NODE_TLS_REJECT_UNAUTHORIZED: "0" };
    expect(withProxies({ provider: "mock", host: "localhost" }, env).via).toBeUndefined();
  });

  test("with an authority added to the trusted ones, every https destination has a proxy", () => {
    const own: FenceEndpoint = { provider: "acme", host: "acme.example", fixed: true };
    const FILE = "/etc/ssl/corp.pem";
    for (const trust of [
      { NODE_EXTRA_CA_CERTS: FILE },
      { SSL_CERT_FILE: FILE },
      { SSL_CERT_DIR: "/etc/ssl/corp" },
      { NODE_USE_SYSTEM_CA: "1" },
      { BUN_OPTIONS: "--smol --use-system-ca" },
      { NODE_OPTIONS: "--use-openssl-ca" },
      { NODE_EXTRA_CA_CERTS: ["", FILE] },
    ]) {
      const env = { ...HTTPS, ...trust };
      expect([trust, proxiesOf("https://api.example/v1", env)]).toEqual([
        trust,
        [{ host: "p.example" }, { host: "q.example" }],
      ]);
      expect(fenceRefusal(listed(["acme"]), withProxies(own, env))).toContain("p.example");
      expect(proxiesOf("https://api.example/v1", { ...env, NO_PROXY: "api.example" })).toEqual([]);
      // It is the proxy that is judged: with none set, nothing changes.
      expect(proxiesOf("https://api.example/v1", trust)).toEqual([]);
    }
    for (const none of [
      Object.fromEntries(CERTIFICATE_VARIABLES.map((name) => [name, ""])),
      { BUN_OPTIONS: "--smol", NODE_OPTIONS: "--max-old-space-size=512" },
    ]) {
      expect(proxiesOf("https://api.example/v1", { ...HTTPS, ...none })).toEqual([]);
    }
  });

  test("a SOCKS proxy is read by the same strict form", () => {
    const via = (all_proxy: string) => proxiesOf("http://localhost:9/v1", { all_proxy });
    for (const scheme of ["socks4", "socks4a", "socks5", "socks5h"]) {
      expect(via(`${scheme}://127.0.0.1:7890`)).toEqual([{ host: "127.0.0.1" }]);
      expect(via(`${scheme}://user:word@Proxy.example:1080/`)).toEqual([{ host: "proxy.example" }]);
    }
    expect(via("socks5://[::1]:7890")).toEqual([{ host: "[::1]" }]);
    const here = (all_proxy: string) =>
      fenceRefusal(
        HERE,
        withProxies({ provider: "local", ...endpointOfUrl("http://localhost:9") }, { all_proxy }),
      );
    expect(here("socks5://127.0.0.1:7890")).toBeUndefined();
    expect(here("socks5://proxy.example:7890")).toContain("proxy.example");
    for (const other of [
      "socks://127.0.0.1:1",
      "socks6://127.0.0.1:1",
      "SOCKS5://127.0.0.1:1",
      "socks5://127.1:1",
      "socks5://127.0.0.1#@proxy.example:1",
      "socks5://user@127.0.0.1:1",
      "socks5://127.0.0.1:99999",
      "ftp://127.0.0.1:1",
    ]) {
      expect([other, via(other)]).toEqual([other, [{}]]);
    }
  });

  test("an entry of a bypass list is trimmed from its ends only", () => {
    const http_proxy = P;
    const entry = `a${" ".repeat(20_000)}b`;
    const read = spyOn(String.prototype, "charCodeAt");
    let steps = 0;
    try {
      proxiesOf("http://localhost:9/v1", { http_proxy, NO_PROXY: entry });
      steps = read.mock.calls.length;
    } finally {
      read.mockRestore();
    }
    // One look at each end: what stands between is never read.
    expect(steps).toBeGreaterThan(0);
    expect(steps).toBeLessThan(10);
    const spaced = `x,${" \t\n\v\f\r".repeat(50)}localhost${" ".repeat(50)}`;
    expect(proxiesOf("http://localhost:9/v1", { http_proxy, NO_PROXY: spaced })).toEqual([]);
    expect(proxiesOf("http://localhost:9/v1", { http_proxy, NO_PROXY: "   " })).toHaveLength(1);
  });

  test("of a variable's several values, each proxy counts and each bypass list must name the host", () => {
    const url = "http://localhost:9/v1";
    const via = (env: Record<string, string | readonly string[]>) =>
      proxiesOf(url, { http_proxy: ["", P], ...env }).map(({ host }) => host);
    expect(via({})).toEqual(["p.example"]);
    expect(via({ http_proxy: [P, "http://127.0.0.1:1", P] })).toEqual(["p.example", "127.0.0.1"]);
    expect(via({ no_proxy: ["localhost", "localhost:9,x"] })).toEqual([]);
    expect(via({ no_proxy: ["localhost", ""] })).toEqual(["p.example"]);
    expect(via({ no_proxy: ["localhost", "x"] })).toEqual(["p.example"]);
    expect(via({ no_proxy: ["localhost", ""], NO_PROXY: "*" })).toEqual([]);
    const tls = { NODE_TLS_REJECT_UNAUTHORIZED: ["0", "1"], HTTPS_PROXY: P };
    expect(proxiesOf("https://api.example", tls)).toEqual([{ host: "p.example" }]);
  });
});

/**
 * Every form of the proxy and bypass variables, compared with where Bun's own `fetch` sends
 * the request: two recording servers stand as proxies, one as the destination. A proxy that
 * gets the request is always in the answer; the answer may name one Bun does not use.
 */
describe("proxiesOf and Bun's fetch agree", () => {
  type Name = "A" | "B" | "V6";
  type Landed = "direct" | Name | "none";
  let hits: Landed[] = [];
  const servers: { stop(force?: boolean): unknown }[] = [];
  /** Records each connection that sends something: a request, a CONNECT or a TLS greeting. */
  const serve = (name: Landed, hostname: string): number => {
    const server = Bun.listen<{ seen?: true }>({
      port: 0,
      hostname,
      socket: {
        open(socket) {
          socket.data = {};
        },
        data(socket) {
          if (socket.data.seen) return;
          socket.data.seen = true;
          hits.push(name);
          socket.end("HTTP/1.1 502 No\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        },
      },
    });
    servers.push(server);
    return server.port;
  };
  let port = 0;
  let a = 0;
  let b = 0;
  let v6: number | undefined;
  beforeAll(() => {
    port = serve("direct", "127.0.0.1");
    a = serve("A", "127.0.0.1");
    b = serve("B", "127.0.0.1");
    try {
      v6 = serve("V6", "::1");
    } catch {
      v6 = undefined; // No IPv6 on this machine: its rows are left out.
    }
  });
  afterAll(() => {
    for (const server of servers) server.stop(true);
  });

  /** The host each proxy is written as, so an answer tells which one it names. */
  const NAME: Readonly<Record<string, Name>> = { "127.0.0.1": "A", localhost: "B", "[::1]": "V6" };

  /**
   * A child that sends one request per step, with the variables the step sets, and prints
   * where the module says each may go. `null` removes a variable.
   */
  const CHILD = `
    const { proxyVariablesInEffect, proxiesOf } = await import(process.env.SCOPE);
    for await (const line of console) {
      const { url, set, whole } = JSON.parse(line);
      for (const [name, value] of Object.entries(set)) {
        if (value === null) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
      // Each row stands alone; a history counts every value seen.
      const answer = proxiesOf(url, whole ? process.env : proxyVariablesInEffect());
      try {
        await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text();
      } catch {}
      console.log(JSON.stringify({ answer }));
    }
  `;
  type Step = {
    readonly url: string;
    readonly set: Record<string, string | null>;
    readonly whole?: true;
  };
  type Got = { readonly via: readonly (Name | "unreadable")[]; readonly landed: Landed };
  async function run(start: Record<string, string>, steps: readonly Step[]): Promise<Got[]> {
    const child = Bun.spawn([process.execPath, "-e", CHILD], {
      env: { SCOPE: join(import.meta.dir, "scope.ts"), ...start },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    const out: Got[] = [];
    try {
      const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      let buffered = "";
      for (const step of steps) {
        hits = [];
        child.stdin.write(`${JSON.stringify(step)}\n`);
        child.stdin.flush();
        while (!buffered.includes("\n")) {
          const { value, done } = await lines.read();
          if (done) throw new Error("the child ended early");
          buffered += value;
        }
        const at = buffered.indexOf("\n");
        const answer = JSON.parse(buffered.slice(0, at)).answer as { host?: string }[];
        buffered = buffered.slice(at + 1);
        expect(hits.length).toBeLessThan(2);
        const via = answer.map(({ host }) =>
          host === undefined ? "unreadable" : (NAME[host] as Name),
        );
        const landed = hits[0] ?? "none";
        // The rule everything rests on: a proxy that got the request is one the answer names.
        if ((landed === "A" || landed === "B") && !via.includes("unreadable")) {
          expect([step, via]).toEqual([step, expect.arrayContaining([landed])]);
        }
        out.push({ via, landed });
      }
    } finally {
      child.kill();
      await child.exited;
    }
    return out;
  }

  /** `lands` is where Bun sends the request: `any` for a proxy that cannot be read. */
  type Row = readonly [
    label: string,
    lands: "direct" | Name | "any",
    via: Got["via"],
    vars: Record<string, string>,
    url?: string,
  ];

  test("each form of the proxy and bypass variables", async () => {
    const A = { http_proxy: `http://127.0.0.1:${a}` };
    const B = `http://localhost:${b}`;
    const bypass = (entry: string, lands: "direct" | "A", via: Got["via"], url?: string): Row => [
      `no_proxy ${JSON.stringify(entry)}${url !== undefined ? ` for ${url}` : ""}`,
      lands,
      via,
      { ...A, no_proxy: entry },
      url,
    ];
    const named = (entry: string, url?: string) => bypass(entry, "direct", [], url);
    const covered = (entry: string, url?: string) => bypass(entry, "direct", ["A"], url);
    const not = (entry: string, url?: string) => bypass(entry, "A", ["A"], url);
    const proxy = (value: string, name?: Name): Row => [
      `http_proxy ${JSON.stringify(value)}`,
      name ?? "any",
      [name ?? "unreadable"],
      { http_proxy: value },
    ];
    const local = `http://localhost:${port}/x`;
    const dotted = `http://localhost.:${port}/x`;
    const secure = `https://127.0.0.1:${port}/x`;
    const SA = { https_proxy: `http://127.0.0.1:${a}` };
    const rows: Row[] = [
      ["no proxy", "direct", [], {}],
      ["a proxy", "A", ["A"], A],
      ["a proxy, for a name", "A", ["A"], A, local],
      // Which variable counts.
      ["both", "A", ["A", "B"], { ...A, HTTP_PROXY: B }],
      ["the upper-case name", "B", ["B"], { HTTP_PROXY: B }],
      ["an empty http_proxy", "B", ["B"], { http_proxy: "", HTTP_PROXY: B }],
      ["a space", "any", ["unreadable", "B"], { http_proxy: " ", HTTP_PROXY: B }],
      ["the https proxies", "direct", [], { https_proxy: B, HTTPS_PROXY: B }],
      ["ALL_PROXY", "direct", ["A"], { ALL_PROXY: A.http_proxy }],
      ["all_proxy", "direct", ["A"], { all_proxy: A.http_proxy }],
      ["NO_PROXY", "direct", [], { ...A, NO_PROXY: "127.0.0.1" }],
      ["two lists, one without the host", "A", ["A"], { ...A, no_proxy: "o", NO_PROXY: "*" }],
      ["and the other way round", "direct", ["A"], { ...A, no_proxy: "*", NO_PROXY: "o" }],
      ["an empty no_proxy", "direct", [], { ...A, no_proxy: "", NO_PROXY: "127.0.0.1" }],
      ["a no_proxy of one space", "A", ["A"], { ...A, no_proxy: " ", NO_PROXY: "127.0.0.1" }],
      ["a named host, an unreadable proxy", "direct", [], { http_proxy: " ", no_proxy: "*" }],
      // The entries that name the host.
      named("*"),
      named("a, * "),
      named("127.0.0.1"),
      named("a, 127.0.0.1 ,b"),
      named("\t127.0.0.1\r\n"),
      named(",,127.0.0.1"),
      named(`127.0.0.1:${port}`),
      named("LocalHost", local),
      named("localhost.", dotted),
      // The entries Bun reads as covering it, which do not count.
      covered(".127.0.0.1"),
      covered("0.0.1"),
      covered(`.127.0.0.1:${port}`),
      covered(".localhost", local),
      // The entries that cover nothing.
      not("7.0.0.1"),
      not("..1"),
      not("."),
      not("127.0.0.0/8"),
      not("*.0.0.1"),
      not(`*:${port}`),
      not(`0.0.1:${port}`),
      not(`127.0.0.1:0${port}`),
      not("127.0.0.1:"),
      not("127.0.0.1:80"),
      not("127.0.0.1:80", "http://127.0.0.1:80/x"),
      not("127.0.0.1."),
      not("a 127.0.0.1"),
      not("a;127.0.0.1"),
      not("http://127.0.0.1"),
      not("\u00a0127.0.0.1"),
      not("ost", local),
      not("localhost.", local),
      not("localhost", dotted),
      not("\u212aay.localhost", `http://kay.localhost:${port}/x`),
      // The forms a proxy is read in.
      proxy(`127.0.0.1:${a}`, "A"),
      proxy(`127.0.0.1:${a}/`, "A"),
      proxy(`http://127.0.0.1:${a}/`, "A"),
      proxy(`http://user:word@127.0.0.1:${a}`, "A"),
      proxy(`LOCALHOST:${b}`, "B"),
      // Any other form is not read.
      proxy(`http://localhost:${b}\\@127.0.0.1:${a}`),
      proxy(`http://localhost:${b}#@127.0.0.1:${a}`),
      proxy(`http://localhost:${b}?@127.0.0.1:${a}`),
      proxy(`http://localhost:${b}/@127.0.0.1:${a}`),
      proxy(`http://u:p@localhost:${b}@127.0.0.1:${a}`),
      proxy(`http://127.0.0.1:${a}/p?q`),
      proxy(`http://user@127.0.0.1:${a}`),
      proxy(`user:word@127.0.0.1:${a}`),
      proxy(` http://127.0.0.1:${a}`),
      proxy(`HTTP://127.0.0.1:${a}`),
      proxy(`http://127.1:${a}`),
      proxy(`http://2130706433:${a}`),
      proxy(`[::1]:${a}`),
      proxy("http://127.0.0.1:99999"),
      // A SOCKS proxy is read as one, whatever the runtime makes of it.
      ["http_proxy, SOCKS", "any", ["A"], { http_proxy: `socks5://127.0.0.1:${a}` }],
      ["all_proxy, SOCKS", "direct", ["A"], { all_proxy: `socks5h://127.0.0.1:${a}` }],
      // An https destination on this computer.
      ["https", "direct", [], {}, secure],
      ["https, a proxy", "A", ["A"], SA, secure],
      ["https, by its name", "B", ["B"], { HTTPS_PROXY: B }, `https://localhost:${port}/x`],
      ["https, both", "A", ["A", "B"], { ...SA, HTTPS_PROXY: B }, secure],
      ["https, a proxy with no scheme", "A", ["A"], { https_proxy: `127.0.0.1:${a}` }, secure],
      ["https, the http proxies", "direct", [], { ...A, HTTP_PROXY: B }, secure],
      ["https, ALL_PROXY", "direct", ["A"], { ALL_PROXY: A.http_proxy }, secure],
      ["https, no_proxy", "direct", [], { ...SA, no_proxy: "127.0.0.1" }, secure],
      ["https, a port", "direct", [], { ...SA, NO_PROXY: `127.0.0.1:${port}` }, secure],
      ["https, a list without it", "A", ["A"], { ...SA, no_proxy: "o", NO_PROXY: "*" }, secure],
      [
        "https, its default port",
        "A",
        ["A"],
        { ...SA, NO_PROXY: "127.0.0.1:443" },
        "https://127.0.0.1:443/x",
      ],
    ];
    expect(rows).toHaveLength(81);
    if (v6 !== undefined) {
      const to = `http://[::1]:${v6}/x`;
      rows.push(not("::1", to), not("[0:0:0:0:0:0:0:1]", to), [
        "http_proxy at [::1]",
        "V6",
        ["V6"],
        { http_proxy: `http://[::1]:${v6}` },
      ]);
    }
    const NONE = Object.fromEntries(PROXY_VARIABLES.map((name) => [name, ""]));
    const got = await run(
      {},
      rows.map(([, , , vars, url]) => ({
        url: url ?? `http://127.0.0.1:${port}/x`,
        set: { ...NONE, ...vars },
        whole: true,
      })),
    );
    expect(got).toHaveLength(rows.length);
    rows.forEach(([label, lands, via, , url], i) => {
      const { landed, via: answer } = got[i] as Got;
      expect([label, answer]).toEqual([label, [...via]]);
      // Not every system resolves `localhost.`: no proxy got the request, which is the answer.
      if (landed === "none" && lands === "direct" && url === dotted) return;
      if (lands !== "any") expect([label, landed]).toEqual([label, lands]);
    });
    // A child sends one request per row, which takes seconds on a slow runner.
  }, 20_000);

  test("an IPv6 destination named in its brackets goes direct", async () => {
    if (v6 === undefined) return;
    const url = `http://[::1]:${v6}/x`;
    for (const no_proxy of ["[::1]", `[::1]:${v6}`]) {
      const got = await run({ http_proxy: `http://127.0.0.1:${a}`, no_proxy }, [{ url, set: {} }]);
      expect(got).toEqual([{ via: [], landed: "V6" }]);
    }
  }, 20_000);

  test("a proxy once set stays one a request may go through: replaced, emptied, removed, set again", async () => {
    const url = `http://127.0.0.1:${port}/x`;
    const A = `http://127.0.0.1:${a}`;
    const B = `http://localhost:${b}`;
    const got = await run({ http_proxy: A }, [
      { url, set: {} },
      { url, set: { http_proxy: B } },
      { url, set: { http_proxy: "" } },
      { url, set: { http_proxy: A } },
      { url, set: { http_proxy: null } },
      { url, set: { http_proxy: "" } },
      { url, set: { http_proxy: B } },
    ]);
    const both: Got["via"] = ["A", "B"];
    expect(got).toEqual([
      { landed: "A", via: ["A"] },
      { landed: "B", via: both },
      { landed: "direct", via: both },
      { landed: "A", via: both },
      { landed: "A", via: both },
      { landed: "A", via: both },
      { landed: "A", via: both },
    ]);
    // Removed and replaced before the first check: what the process started with counts.
    expect(await run({ http_proxy: A }, [{ url, set: { http_proxy: null } }])).toEqual([
      { landed: "A", via: ["A"] },
    ]);
  }, 20_000);

  test("a bypass list counts only when it named the host from the start", async () => {
    const url = `http://127.0.0.1:${port}/x`;
    const http_proxy = `http://127.0.0.1:${a}`;
    const A: Got = { landed: "A", via: ["A"] };
    expect(
      await run({ http_proxy, NO_PROXY: "" }, [
        { url, set: {} },
        { url, set: { NO_PROXY: null } },
        { url, set: { NO_PROXY: "127.0.0.1" } },
      ]),
    ).toEqual([A, A, A]);
    expect(
      await run({ http_proxy, NO_PROXY: "127.0.0.1" }, [
        { url, set: {} },
        { url, set: { NO_PROXY: "" } },
      ]),
    ).toEqual([{ landed: "direct", via: [] }, A]);
    // Set while it runs, a list may or may not be taken up.
    expect(
      await run({ http_proxy }, [
        { url, set: { NO_PROXY: null } },
        { url, set: { NO_PROXY: "127.0.0.1" } },
      ]),
    ).toEqual([A, A]);
  }, 20_000);
});

/** What a process that starts with `env` runs, as the line it prints. */
async function childSays(
  script: string,
  env: Record<string, string>,
  ...options: string[]
): Promise<unknown> {
  const child = Bun.spawn([process.execPath, ...options, "-e", script], {
    env: { SCOPE: join(import.meta.dir, "scope.ts"), ...env },
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = await new Response(child.stdout).text();
  await child.exited;
  return JSON.parse(out);
}

describe("the check before a request", () => {
  test("reads what decides which certificates are trusted, from the process", async () => {
    const CHILD = `
      const { requestRefusal, runWithScope } = await import(process.env.SCOPE);
      const locality = { mode: "listed", providers: ["acme"], hosts: [] };
      const at = { provider: "acme", host: "acme.example", fixed: true };
      const said = runWithScope({ locality }, () => requestRefusal(at));
      console.log(JSON.stringify(said ?? "allowed"));
    `;
    const HTTPS_PROXY = "http://proxy.example:3128";
    const FILE = "/nowhere/corp.pem";
    expect(await childSays(CHILD, { HTTPS_PROXY })).toBe("allowed");
    const rows: readonly (readonly [Record<string, string>, ...string[]])[] = [
      [{ NODE_TLS_REJECT_UNAUTHORIZED: "0" }],
      [{ NODE_EXTRA_CA_CERTS: FILE }],
      [{ SSL_CERT_FILE: FILE }],
      [{ SSL_CERT_DIR: FILE }],
      [{ NODE_USE_SYSTEM_CA: "1" }],
      [{ BUN_OPTIONS: "--use-system-ca" }],
      [{}, "--use-system-ca"],
    ];
    for (const [env, ...options] of rows) {
      const said = await childSays(CHILD, { HTTPS_PROXY, ...env }, ...options);
      expect([env, options, said]).toEqual([
        env,
        options,
        expect.stringContaining("through the proxy proxy.example"),
      ]);
    }
    // A child per row, which takes seconds on a slow runner.
  }, 20_000);

  test("two copies of the package share the values seen", async () => {
    const CHILD = `
      const first = await import(process.env.SCOPE);
      process.env.http_proxy = "http://proxy.example:3128";
      first.proxyVariablesInEffect();
      Reflect.deleteProperty(process.env, "http_proxy");
      const second = await import(process.env.SCOPE + "?copy");
      console.log(JSON.stringify([
        first.proxyVariablesInEffect !== second.proxyVariablesInEffect,
        second.proxyVariablesInEffect().http_proxy,
      ]));
    `;
    expect(await childSays(CHILD, {})).toEqual([true, ["", "http://proxy.example:3128"]]);
  }, 20_000);
});
