/**
 * `./webhook` and the Standard Webhooks signature: a stored URL with a name or password, or
 * naming this computer or a private network, is refused before it is kept; a name that
 * resolves to one is refused when the request is made; a redirect is a failure and is never
 * followed; a 2xx is ok. The signature matches the scheme's published example and an
 * independent HMAC. Every name here resolves through the injected resolver: no test reaches
 * real DNS.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import {
  newStandardSecret,
  standardSecretBytes,
  standardSignature,
  standardSignedPayload,
} from "./lib/sign";
import {
  __setPrivateHostsAllowedForTest,
  _setDnsLookup,
  postWebhook,
  webhookUrlProblem,
} from "./webhook";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  _setDnsLookup(undefined);
  __setPrivateHostsAllowedForTest(false);
});

/** Resolve every name to `address`, and count the lookups. */
function resolveTo(address: string): { lookups: string[] } {
  const seen = { lookups: [] as string[] };
  _setDnsLookup(async (host) => {
    seen.lookups.push(host);
    return { address, family: address.includes(":") ? 6 : 4 };
  });
  return seen;
}

const post = (url: string, body = "{}") =>
  postWebhook({ url, headers: { "webhook-id": "n1" }, body, signal: AbortSignal.timeout(5_000) });

describe("a webhook URL, before it is kept", () => {
  test("a public https URL is kept", () => {
    expect(webhookUrlProblem("https://hooks.example.com/in/abc")).toBeUndefined();
  });

  test("a name or password in the URL is refused", () => {
    const withUser = ["https://", "ana", ":", "pw", "@hooks.example.com/in"].join("");
    expect(webhookUrlProblem(withUser)).toMatch(/must not carry a name or password/);
    expect(webhookUrlProblem("https://ana@hooks.example.com/in")).toMatch(/name or password/);
  });

  test("this computer and private networks are refused, by name or by address", () => {
    const refused = [
      "http://localhost:8080/in",
      "http://127.0.0.1/in",
      "http://10.0.0.1/in",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]:9000/in",
      "http://192.168.1.20/in",
    ];
    const reasons = refused.map(webhookUrlProblem);
    expect(reasons.filter((r) => r?.includes("not this computer or its network"))).toHaveLength(
      refused.length,
    );
  });

  test("a scheme other than http or https is refused", () => {
    expect(webhookUrlProblem("file:///etc/passwd")).toMatch(/http: or https:/);
    expect(webhookUrlProblem("not a url")).toMatch(/not a URL/);
  });
});

describe("a webhook POST", () => {
  test("a name that resolves to a private address is refused, and nothing is sent", async () => {
    const seen = resolveTo("10.0.0.5");
    const answer = await post("https://hooks.example.test/in");
    expect(answer.ok).toBe(false);
    if (answer.ok) return;
    expect(answer.status).toBeUndefined();
    expect(answer.error).toBe('SSRF: host "hooks.example.test" resolves to private IP 10.0.0.5');
    expect(seen.lookups).toEqual(["hooks.example.test"]);
  });

  test("a URL refused at write is refused at send too, without a lookup", async () => {
    const seen = resolveTo("93.184.216.34");
    const answer = await post("http://169.254.169.254/latest/meta-data");
    expect(answer).toMatchObject({ ok: false });
    expect(seen.lookups).toEqual([]);
  });

  test("a 2xx is ok, sent to the address that was checked", async () => {
    let received: { headers: Headers; body: string } | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        received = { headers: req.headers, body: await req.text() };
        return new Response("ok", { status: 204 });
      },
    });
    servers.push(server);
    __setPrivateHostsAllowedForTest(true);
    const seen = resolveTo("127.0.0.1");
    const answer = await post(`http://hooks.example.test:${server.port}/in`, '{"a":1}');
    expect(answer).toEqual({ ok: true, status: 204 });
    expect(seen.lookups).toEqual(["hooks.example.test"]);
    expect(received?.body).toBe('{"a":1}');
    expect(received?.headers.get("webhook-id")).toBe("n1");
    expect(received?.headers.get("content-type")).toBe("application/json");
  });

  test("a 3xx is a failure, and its Location is never fetched", async () => {
    let followed = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        if (new URL(req.url).pathname === "/elsewhere") {
          followed += 1;
          return new Response("ok");
        }
        return new Response(null, { status: 302, headers: { location: "/elsewhere" } });
      },
    });
    servers.push(server);
    __setPrivateHostsAllowedForTest(true);
    resolveTo("127.0.0.1");
    const answer = await post(`http://hooks.example.test:${server.port}/in`);
    expect(answer.ok).toBe(false);
    if (answer.ok) return;
    expect(answer.error).toMatch(/redirect/);
    expect(answer.error).not.toContain("/elsewhere");
    expect(followed).toBe(0);
  });

  test("any other status is a failure that quotes nothing the endpoint sent", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("internal detail 7c1e", { status: 500 }),
    });
    servers.push(server);
    __setPrivateHostsAllowedForTest(true);
    resolveTo("127.0.0.1");
    const answer = await post(`http://hooks.example.test:${server.port}/in`);
    expect(answer).toEqual({ ok: false, status: 500, error: "the endpoint answered 500" });
  });
});

describe("the Standard Webhooks signature", () => {
  test("matches the scheme's published example", () => {
    const secret = ["whsec", "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"].join("_");
    expect(
      standardSignature(secret, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}'),
    ).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  test("is an HMAC-SHA256 over id.timestamp.body, keyed by the secret's bytes", () => {
    const secret = newStandardSecret();
    expect(secret.startsWith("whsec_")).toBe(true);
    expect(standardSecretBytes(secret)).toHaveLength(32);
    const body = '{"kind":"approval-parked"}';
    const key = Buffer.from(secret.slice("whsec_".length), "base64");
    const mac = createHmac("sha256", key).update(`n1.1700000000.${body}`).digest("base64");
    expect(standardSignedPayload("n1", 1_700_000_000, body)).toBe(`n1.1700000000.${body}`);
    expect(standardSignature(secret, "n1", 1_700_000_000, body)).toBe(`v1,${mac}`);
  });

  test("a whsec_ secret that is not base64 is refused", () => {
    expect(() => standardSecretBytes(["whsec", "not base64!"].join("_"))).toThrow(/base64/);
  });
});
