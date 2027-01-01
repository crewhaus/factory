import { afterAll, beforeAll, expect, test } from "bun:test";
import { type FakeCloudflare, fakeCloudflare } from "./cloudflare";

let cf: FakeCloudflare;
beforeAll(() => {
  cf = fakeCloudflare();
});
afterAll(async () => {
  await cf.stop();
});

const call = async (method: string, path: string, body?: unknown, bearer = cf.apiToken) => {
  const res = await fetch(`${cf.apiBase}${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const { success, result } = (await res.json()) as { success: boolean; result: unknown };
  return { status: res.status, success, result };
};
const TUNNELS = "/accounts/acct-fake/cfd_tunnel";

test("another token is 401, and a refused path 403", async () => {
  expect(await call("GET", "/user/tokens/verify", undefined, "another")).toMatchObject({
    status: 401,
    success: false,
  });
  cf.refuse((method, path) => method === "GET" && path.endsWith("/verify"));
  expect((await call("GET", "/user/tokens/verify")).status).toBe(403);
  cf.refuse(undefined);
  expect((await call("GET", "/user/tokens/verify")).status).toBe(200);
});

test("a zone it has is found by name, and no other", async () => {
  expect((await call("GET", "/zones?name=example.test")).result).toMatchObject([
    { name: "example.test", account: { id: "acct-fake" } },
  ]);
  expect((await call("GET", "/zones?name=other.test")).result).toEqual([]);
});

test("writing a configuration replaces the whole of it, and raises its version", async () => {
  const made = (await call("POST", TUNNELS, { name: "t", config_src: "cloudflare" })).result as {
    id: string;
  };
  const at = `${TUNNELS}/${made.id}/configurations`;
  const rules = [{ hostname: "a.example.test", service: "x" }, { service: "http_status:404" }];
  await call("PUT", at, { config: { ingress: rules, "warp-routing": { enabled: true } } });
  await call("PUT", at, { config: { ingress: rules.slice(1) } });
  expect((await call("GET", at)).result).toMatchObject({
    version: 2,
    config: { ingress: rules.slice(1) },
  });
  expect(cf.configurationOf(made.id).config).toEqual({ ingress: rules.slice(1) });
  expect((await call("GET", `${TUNNELS}?name=t`)).result).toMatchObject([{ id: made.id }]);
});

test("a tunnel made without saying who manages it is managed locally", async () => {
  expect((await call("POST", TUNNELS, { name: "l" })).result).toMatchObject({
    config_src: "local",
  });
});

test("DNS records are read by name and type, made once, and patched", async () => {
  const at = "/zones/zone-1/dns_records";
  const sent = { type: "CNAME", name: "h.example.test", content: "one", proxied: true };
  const made = (await call("POST", at, sent)).result as { id: string };
  expect((await call("POST", at, sent)).status).toBe(400);
  expect((await call("GET", `${at}?name=h.example.test&type=A`)).result).toEqual([]);
  await call("PATCH", `${at}/${made.id}`, { content: "two" });
  expect((await call("GET", `${at}?name=h.example.test`)).result).toMatchObject([
    { content: "two", proxied: true },
  ]);
});

test("what it records holds none of its tokens", async () => {
  const tunnel = cf.tunnel("with-a-connector");
  const given = (await call("GET", `${TUNNELS}/${tunnel.id}/token`)).result;
  expect(given).toBe(cf.connectorToken(tunnel.id));
  const kept = JSON.stringify(cf.requests());
  expect(cf.requests().length).toBeGreaterThan(5);
  expect(kept).not.toContain(cf.apiToken);
  expect(kept).not.toContain(cf.connectorToken(tunnel.id));
});
