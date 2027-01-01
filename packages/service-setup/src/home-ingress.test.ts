import { afterEach, describe, expect, test } from "bun:test";
import { type FakeCloudflare, type RecordedRequest, fakeCloudflare } from "service-fakes";
import { type IngressRule, mergeIngress } from "./cloudflare";
import {
  HOOKS_PATH_RULE,
  type HomeIngressPlan,
  applyHomeIngress,
  homeIngressRules,
  planHomeIngress,
} from "./home-ingress";

const HOST = "hooks.example.test";
const hooks = (port: number, extra?: IngressRule["extra"]): IngressRule => ({
  hostname: HOST,
  path: HOOKS_PATH_RULE,
  service: `http://127.0.0.1:${port}`,
  ...(extra !== undefined ? { extra } : {}),
});
const REST: IngressRule = { hostname: HOST, service: "http_status:404" };
const CATCH_ALL: IngressRule = { service: "http_status:404" };

const rulesOf = (existing: readonly IngressRule[], port = 4210, hostname = HOST) => {
  const answer = homeIngressRules(existing, { hostname, port });
  if (!answer.ok) throw new Error(answer.reason);
  // What is accepted is what a write sends: the normalising pass changes nothing.
  expect(mergeIngress(answer.rules, [])).toEqual([...answer.rules]);
  return answer;
};
const refusalOf = (existing: readonly IngressRule[], hostname = HOST): string => {
  const answer = homeIngressRules(existing, { hostname, port: 4210 });
  if (answer.ok) throw new Error("accepted");
  return answer.reason;
};

describe("the tunnel's rules", () => {
  test("an empty tunnel gets /hooks/ first, a 404 for the rest of the host, then a catch-all", () => {
    expect(rulesOf([]).rules).toEqual([hooks(4210), REST, CATCH_ALL]);
    expect(HOOKS_PATH_RULE.startsWith("^")).toBe(true);
  });

  test("every other rule keeps its order, its fields and its catch-all, after Home's two", () => {
    const others: IngressRule[] = [
      { hostname: "*.example.test", service: "http://127.0.0.1:9000" },
      {
        hostname: "admin.example.test",
        service: "http://127.0.0.1:9001",
        path: "^/x",
        extra: { originRequest: { access: { required: true, teamName: "acme", audTag: ["a"] } } },
      },
      { service: "http://127.0.0.1:9002", extra: { originRequest: { noTLSVerify: true } } },
    ];
    const { rules, unchanged } = rulesOf(others);
    expect(unchanged).toBe(false);
    expect(rules.slice(0, 2)).toEqual([hooks(4210), REST]);
    expect(JSON.stringify(rules.slice(2))).toBe(JSON.stringify(others));
    expect(rulesOf(rules)).toEqual({ ok: true, rules, unchanged: true });
  });

  test("Home's own rules move to the new port and to the front, and keep what was added to them", () => {
    const access = { originRequest: { access: { required: true } } };
    const wild: IngressRule = { hostname: "*.example.test", service: "http://127.0.0.1:9000" };
    const { rules, unchanged } = rulesOf([wild, hooks(4211, access), REST, CATCH_ALL], 4212);
    expect(unchanged).toBe(false);
    expect(rules).toEqual([hooks(4212, access), REST, wild, CATCH_ALL]);
  });

  test("a host name that serves something else is refused, in any letter case", () => {
    for (const rule of [
      { hostname: HOST, service: "http://127.0.0.1:9000" },
      { hostname: "HOOKS.Example.Test", service: "http://127.0.0.1:9000" },
      { hostname: HOST, path: "^/hooks/", service: "http://10.0.0.7:4210" },
      { hostname: HOST, path: "^/other/", service: "http://127.0.0.1:4210" },
      { hostname: `${HOST}.`, service: "http://127.0.0.1:9000" },
    ]) {
      expect(refusalOf([rule, CATCH_ALL])).toContain("not Home's");
    }
  });

  test("a host name is the same one in its Unicode spelling, and a rule for none is refused", () => {
    const ascii = "hooks.xn--bcher-kva.test";
    const theirs = { hostname: "hooks.b\u00fccher.test", service: "http://127.0.0.1:9000" };
    expect(refusalOf([theirs, CATCH_ALL], ascii)).toContain("not Home's");
    const wild: IngressRule = { hostname: "*.b\u00fccher.test", service: "http://127.0.0.1:9000" };
    expect(rulesOf([wild, CATCH_ALL], 4210, ascii).rules.slice(2)).toEqual([wild, CATCH_ALL]);
    const none = { hostname: "no host.test", service: "http://127.0.0.1:9000" };
    expect(refusalOf([none, CATCH_ALL])).toContain('"no host.test", which is no host name');
  });

  test("a rule for every host name that is not a plain last rule is refused", () => {
    const anywhere: IngressRule = { path: "^/x", service: "http://127.0.0.1:9000" };
    const star: IngressRule = { hostname: "*", service: "http://127.0.0.1:9000" };
    for (const list of [
      [anywhere, CATCH_ALL],
      [CATCH_ALL, REST],
      [anywhere],
      [star],
      [star, CATCH_ALL],
    ]) {
      expect(refusalOf(list)).toContain("not a plain last rule");
    }
  });
});

describe("against an account", () => {
  let cf: FakeCloudflare;
  afterEach(async () => {
    await cf.stop();
  });
  const input = { hostname: HOST, zone: "example.test", tunnel: "crewhaus-hooks", port: 4210 };
  const auth = () => ({ apiToken: cf.apiToken });
  const deps = () => ({ apiBase: cf.apiBase });
  const plan = (over: Partial<typeof input> = {}) =>
    planHomeIngress(auth(), { ...input, ...over }, deps());
  const apply = (made: HomeIngressPlan) => applyHomeIngress(auth(), made, deps());
  const writes = (all: readonly RecordedRequest[] = cf.requests()) =>
    all.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path.split("/").at(-1)}`);

  test("the plan only reads; applying it writes once, and again writes nothing", async () => {
    cf = fakeCloudflare();
    const made = await plan();
    expect(cf.requests().length).toBeGreaterThan(3);
    expect(writes()).toEqual([]);
    const done = await apply(made);
    expect(done).toMatchObject({ tunnelName: "crewhaus-hooks", needsConnector: true });
    expect(done.changes.map((c) => c.outcome)).toEqual(["created", "updated", "created"]);
    expect(JSON.stringify(done)).not.toContain(cf.connectorToken(done.tunnelId));
    const [tunnel] = cf.tunnels();
    expect(tunnel).toMatchObject({ name: "crewhaus-hooks", config_src: "cloudflare" });
    expect(cf.records()).toMatchObject([
      { type: "CNAME", name: HOST, content: `${tunnel?.id}.cfargotunnel.com`, proxied: true },
    ]);
    expect(cf.configurationOf(done.tunnelId).config).toMatchObject({
      ingress: [hooks(4210), REST, CATCH_ALL],
    });
    expect(writes()).toHaveLength(3);
    const again = await apply(await plan());
    expect(again.changes.map((c) => c.outcome)).toEqual(["unchanged", "unchanged", "unchanged"]);
    expect(writes()).toHaveLength(3);
  });

  test("the rest of a tunnel's configuration survives the write", async () => {
    cf = fakeCloudflare();
    const held = cf.tunnel("crewhaus-hooks", {
      status: "healthy",
      config: {
        ingress: [{ hostname: "a.example.test", service: "http://127.0.0.1:9000" }, CATCH_ALL],
        "warp-routing": { enabled: true },
      },
    });
    const done = await apply(await plan());
    expect(done.needsConnector).toBe(false);
    expect(cf.configurationOf(held.id).config).toEqual({
      ingress: [
        hooks(4210),
        REST,
        { hostname: "a.example.test", service: "http://127.0.0.1:9000" },
        CATCH_ALL,
      ],
      "warp-routing": { enabled: true },
    });
  });

  test("a DNS name in use, and a tunnel managed elsewhere, are refused with nothing written", async () => {
    cf = fakeCloudflare({ zones: ["example.test", "other.test"] });
    cf.record({ type: "A", name: HOST, content: "192.0.2.7" });
    await expect(plan()).rejects.toThrow(/already has a DNS record .*\(A 192\.0\.2\.7\)/);
    cf.record({ type: "CNAME", name: "h.other.test", content: "else.cfargotunnel.com" });
    await expect(plan({ hostname: "h.other.test", zone: "other.test" })).rejects.toThrow(
      /already has a DNS record .*else\.cfargotunnel\.com/,
    );
    cf.tunnel("theirs", { configSrc: "local" });
    await expect(plan({ hostname: "free.example.test", tunnel: "theirs" })).rejects.toThrow(
      /locally managed/,
    );
    cf.tunnel("busy", { config: { ingress: [{ hostname: "b.example.test", service: "x" }] } });
    await expect(plan({ hostname: "b.example.test", tunnel: "busy" })).rejects.toMatchObject({
      options: { fix: expect.stringContaining("--tunnel <name>") },
    });
    expect(writes()).toEqual([]);
  });

  test("an address that leads to another Home that is running is refused, with nothing written", async () => {
    cf = fakeCloudflare();
    const theirs = { ingress: [hooks(4215), REST, CATCH_ALL] };
    const held = cf.tunnel("crewhaus-hooks", { status: "healthy", config: theirs });
    await expect(plan()).rejects.toMatchObject({
      message: expect.stringContaining("already leads to a Home, on port 4215"),
      options: { code: "in_use", fix: expect.stringContaining("another --hostname") },
    });
    expect(writes()).toEqual([]);
    expect(cf.configurationOf(held.id).config).toEqual(theirs);
    // The same port changes no rule; one of this Home's own moves; a tunnel nothing runs is free.
    expect(await plan({ port: 4215 })).toMatchObject({ unchanged: true });
    const own = await planHomeIngress(auth(), { ...input, ours: true }, deps());
    expect(own.rules[0]).toEqual(hooks(4210));
    cf.tunnel("idle", { config: theirs });
    expect((await plan({ tunnel: "idle" })).rules[0]).toEqual(hooks(4210));
  });

  test("a DNS record is found in either spelling of its name, and this tunnel's own is kept", async () => {
    cf = fakeCloudflare({ zones: ["xn--bcher-kva.test"] });
    const bücher = { hostname: "hooks.xn--bcher-kva.test", zone: "xn--bcher-kva.test" };
    const [name, tunnel] = ["hooks.b\u00fccher.test", cf.tunnel("crewhaus-hooks")];
    cf.record({ type: "CNAME", name, content: `${tunnel.id}.cfargotunnel.com` });
    const done = await apply(await plan(bücher));
    expect(done.changes.at(-1)?.outcome).toBe("unchanged");
    expect(cf.records()).toHaveLength(1);
    cf.record({ type: "A", name, content: "192.0.2.7" });
    await expect(plan(bücher)).rejects.toThrow(/already has a DNS record .*\(A 192\.0\.2\.7\)/);
  });

  test("a tunnel that appears between the plan and the write is left as it is", async () => {
    cf = fakeCloudflare();
    const made = await plan();
    const other = cf.tunnel("crewhaus-hooks", { config: { ingress: [CATCH_ALL] } });
    await expect(apply(made)).rejects.toThrow(/made by someone else/);
    expect(cf.configurationOf(other.id)).toEqual({ version: 0, config: { ingress: [CATCH_ALL] } });
    expect(writes()).toEqual([]);
  });

  test("each step is said as it is done, so a failure half way can name what was", async () => {
    cf = fakeCloudflare();
    const made = await plan();
    cf.refuse((method, path) => method === "POST" && path.endsWith("/dns_records"));
    const said: string[] = [];
    await expect(
      applyHomeIngress(auth(), made, deps(), (c) => said.push(`${c.summary} ${c.outcome}`)),
    ).rejects.toMatchObject({ options: { status: 403 } });
    expect(said).toEqual(['tunnel "crewhaus-hooks" created', `rules for ${HOST} updated`]);
  });
});
