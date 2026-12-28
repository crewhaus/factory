import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteBudgetStore } from "@crewhaus/durable-state";
import { ErrorCode } from "@crewhaus/gateway-protocol";
import { type Tenant, buildTenant } from "@crewhaus/tenancy";
import {
  GatewayServerError,
  HOME_RUN_TENANT,
  type JwtClaims,
  PROTOCOL_VERSION,
  type RunEventSource,
  createGatewayServer,
  signJwt,
  statusFor,
  verifyJwt,
} from "./index";

/**
 * Forge a token with an arbitrary header + claims (signed with `secret`) so
 * we can exercise rejection paths `signJwt` would never produce — e.g. an
 * `alg: none` header or a body with no `exp`.
 */
function forgeToken(
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  secret: string,
): string {
  const b64url = (s: string): string =>
    Buffer.from(s, "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const sig = createHmac("sha256", secret)
    .update(data)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${data}.${sig}`;
}

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "gateway-server-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const SECRET = "test-secret-do-not-use-in-prod";

function makeServer(
  handler: Parameters<typeof createGatewayServer>[0]["handler"] = async () => ({ ok: true }),
): {
  server: ReturnType<typeof createGatewayServer>;
  tenantA: Tenant;
  tenantB: Tenant;
} {
  const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
  const tenantB = buildTenant("tenant-b", { tenantsRoot: tmp });
  const server = createGatewayServer({
    jwtSecret: SECRET,
    tenantsRoot: tmp,
    handler,
    tenantOverrides: { "tenant-a": tenantA, "tenant-b": tenantB },
  });
  return { server, tenantA, tenantB };
}

describe("JWT round-trip", () => {
  test("sign + verify with the same secret", () => {
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const claims = verifyJwt(token, SECRET);
    expect(claims.tenant_id).toBe("tenant-a");
  });

  test("rejects wrong secret", () => {
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    expect(() => verifyJwt(token, "wrong-secret")).toThrow(/signature mismatch/);
  });

  test("rejects malformed token", () => {
    expect(() => verifyJwt("not.a.jwt.too.many.parts", SECRET)).toThrow(/3 segments/);
  });

  test("rejects expired token", () => {
    const exp = Math.floor((Date.now() - 60_000) / 1000);
    const token = signJwt({ tenant_id: "tenant-a", exp }, SECRET);
    expect(() => verifyJwt(token, SECRET)).toThrow(/expired/);
  });

  test("a reserved tenant id is refused in any letter case; ids that only resemble it verify", () => {
    for (const id of [HOME_RUN_TENANT, "HOME", "Home"]) {
      expect(() => verifyJwt(signJwt({ tenant_id: id }, SECRET), SECRET)).toThrow(
        "JWT tenant_id is reserved",
      );
    }
    for (const id of ["home-team", "Home2", "tenant-b"]) {
      expect(verifyJwt(signJwt({ tenant_id: id }, SECRET), SECRET).tenant_id).toBe(id);
    }
  });

  test("rejects invalid tenant_id (path traversal)", () => {
    const token = signJwt({ tenant_id: "../etc" }, SECRET);
    expect(() => verifyJwt(token, SECRET)).toThrow(/invalid tenantId/);
  });

  test("valid short-lived HS256 token verifies", () => {
    const iat = Math.floor(Date.now() / 1000);
    const token = signJwt({ tenant_id: "tenant-a", iat, exp: iat + 300 }, SECRET);
    const claims = verifyJwt(token, SECRET);
    expect(claims.tenant_id).toBe("tenant-a");
    expect(claims.exp).toBe(iat + 300);
  });

  test("rejects token with no exp claim (CWE-613)", () => {
    // Forge directly — `signJwt` always injects an exp.
    const token = forgeToken({ alg: "HS256", typ: "JWT" }, { tenant_id: "tenant-a" }, SECRET);
    expect(() => verifyJwt(token, SECRET)).toThrow(/missing exp/);
  });

  test("rejects token whose header alg is not HS256", () => {
    const iat = Math.floor(Date.now() / 1000);
    const token = forgeToken(
      { alg: "none", typ: "JWT" },
      { tenant_id: "tenant-a", iat, exp: iat + 300 },
      SECRET,
    );
    expect(() => verifyJwt(token, SECRET)).toThrow(/unsupported alg/);
  });

  test("rejects token whose header typ is not JWT", () => {
    const iat = Math.floor(Date.now() / 1000);
    const token = forgeToken(
      { alg: "HS256", typ: "JWE" },
      { tenant_id: "tenant-a", iat, exp: iat + 300 },
      SECRET,
    );
    expect(() => verifyJwt(token, SECRET)).toThrow(/unsupported typ/);
  });

  test("rejects a token whose lifetime exceeds the 24h ceiling", () => {
    const iat = Math.floor(Date.now() / 1000);
    const token = signJwt({ tenant_id: "tenant-a", iat, exp: iat + 25 * 60 * 60 }, SECRET);
    expect(() => verifyJwt(token, SECRET)).toThrow(/lifetime exceeds maximum/);
  });
});

describe("server.handle (T2/T3 contract)", () => {
  test("authenticated runs.create dispatches to handler", async () => {
    let received: unknown;
    const { server } = makeServer(async ({ method, params, tenant }) => {
      received = { method, params, tenantId: tenant.id };
      return { runId: "run_x", sessionId: "sess_x", tenantId: tenant.id };
    });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const res = await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "hi" },
      },
    });
    expect(res).toEqual({
      protocol: "crewhaus.v1",
      id: "1",
      result: { runId: "run_x", sessionId: "sess_x", tenantId: "tenant-a" },
    });
    expect(received).toEqual({
      method: "runs.create",
      params: { spec: "s", input: "hi" },
      tenantId: "tenant-a",
    });
  });

  test("missing bearer → 401 unauthorized", async () => {
    const { server } = makeServer();
    const res = await server.handle({
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({ error: { code: "unauthorized" } });
  });

  test("expired JWT → 401 unauthorized", async () => {
    const { server } = makeServer();
    const exp = Math.floor((Date.now() - 60_000) / 1000);
    const token = signJwt({ tenant_id: "tenant-a", exp }, SECRET);
    const res = await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({
      error: { code: "unauthorized", message: expect.stringMatching(/expired/) },
    });
  });

  test("malformed envelope → 400 bad_request", async () => {
    const { server } = makeServer();
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const res = await server.handle({
      bearer: token,
      body: { protocol: "crewhaus.v0", id: "1", method: "x", params: {} },
    });
    expect(res).toMatchObject({ error: { code: "bad_request" } });
  });
});

describe("budget enforcement", () => {
  test("recordUsage increments cumulative usage", async () => {
    const { server } = makeServer();
    await server.recordUsage("tenant-a", { input: 1000, output: 200 });
    await server.recordUsage("tenant-a", { input: 500, output: 100 });
    expect(await server.usage("tenant-a")).toEqual({ input: 1500, output: 300 });
  });

  test("exhausted input budget → 429 budget_exceeded", async () => {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    const tinyA: Tenant = { ...tenantA, budget: { maxInputTokens: 100, maxOutputTokens: 100 } };
    const server = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tinyA },
    });
    await server.recordUsage("tenant-a", { input: 999, output: 0 });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const res = await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({
      error: { code: "budget_exceeded", message: expect.stringMatching(/input tokens/) },
    });
  });

  // SECURITY: without an in-flight reservation, concurrent requests all pass
  // checkBudget (which only sees recorded usage = 0) before any records, so a
  // burst blows past the cap. The reservation counts each in-flight request.
  test("in-flight reservation bounds a concurrent burst (TOCTOU)", async () => {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    const tinyA: Tenant = { ...tenantA, budget: { maxInputTokens: 100, maxOutputTokens: 100 } };
    const server = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tinyA },
      estimateUsage: () => ({ input: 60, output: 0 }),
    });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const req = (id: string) =>
      server.handle({
        bearer: token,
        body: {
          protocol: "crewhaus.v1",
          id,
          method: "runs.create",
          params: { spec: "s", input: "" },
        },
      });
    // Three concurrent requests @ 60 est. tokens vs a 100-token budget: with
    // recorded usage 0, all three would pass the old check; the cumulative
    // reservation (60+60+60) blocks the 2nd and 3rd.
    const results = await Promise.all([req("1"), req("2"), req("3")]);
    const rejected = results.filter(
      (r) =>
        typeof r === "object" &&
        r !== null &&
        "error" in r &&
        (r as { error: { code: string } }).error.code === "budget_exceeded",
    );
    expect(rejected.length).toBeGreaterThanOrEqual(2);
  });

  // SECURITY (audit R3): two gateway "replicas" sharing a durable budget
  // store enforce ONE budget. Before the seam each replica had its own
  // in-memory maps, multiplying every tenant budget by the replica count.
  test("replicas sharing a SqliteBudgetStore enforce a single budget", async () => {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    const tinyA: Tenant = { ...tenantA, budget: { maxInputTokens: 100, maxOutputTokens: 100 } };
    const storeFile = join(tmp, "budget.db");
    const mk = () =>
      createGatewayServer({
        jwtSecret: SECRET,
        tenantsRoot: tmp,
        handler: async () => ({ ok: true }),
        tenantOverrides: { "tenant-a": tinyA },
        estimateUsage: () => ({ input: 60, output: 0 }),
        budgetStore: new SqliteBudgetStore({ path: storeFile }),
      });
    const replicaA = mk();
    const replicaB = mk();
    // Usage recorded through replica A is visible to replica B...
    await replicaA.recordUsage("tenant-a", { input: 70, output: 0 });
    expect(await replicaB.usage("tenant-a")).toEqual({ input: 70, output: 0 });
    // ...and bounds replica B's requests (70 recorded + 60 estimate >= 100).
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const res = await replicaB.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({
      error: { code: "budget_exceeded", message: expect.stringMatching(/input tokens 130\/100/) },
    });
  });

  test("reservation is released after each request (sequential requests aren't starved)", async () => {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    const tinyA: Tenant = { ...tenantA, budget: { maxInputTokens: 100, maxOutputTokens: 100 } };
    const server = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tinyA },
      estimateUsage: () => ({ input: 60, output: 0 }),
    });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const req = () =>
      server.handle({
        bearer: token,
        body: {
          protocol: "crewhaus.v1",
          id: "x",
          method: "runs.create",
          params: { spec: "s", input: "" },
        },
      });
    // Run-to-completion releases the 60-token reservation, so the next request
    // (recorded usage still 0 here) reserves freshly and succeeds.
    const a = await req();
    const b = await req();
    expect(a).not.toMatchObject({ error: { code: "budget_exceeded" } });
    expect(b).not.toMatchObject({ error: { code: "budget_exceeded" } });
  });
});

describe("SLO intake gate (ops item 37)", () => {
  function gatedServer(gate: () => { paused: boolean; reason?: string }) {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    return createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tenantA },
      intakeGate: gate,
    });
  }
  const req = (server: ReturnType<typeof createGatewayServer>) =>
    server.handle({
      bearer: signJwt({ tenant_id: "tenant-a" }, SECRET),
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "hi" },
      },
    });

  test("paused intake → request refused down the 429 budget_exceeded path", async () => {
    const server = gatedServer(() => ({ paused: true, reason: "SLO breach: ttft_ms" }));
    const res = await req(server);
    expect(res).toMatchObject({
      error: { code: "budget_exceeded", message: expect.stringMatching(/intake paused \(SLO\)/) },
    });
    expect(statusFor("budget_exceeded")).toBe(429);
  });

  test("resumed (cleared) intake → request admitted normally", async () => {
    const server = gatedServer(() => ({ paused: false }));
    const res = await req(server);
    expect(res).toMatchObject({ id: "1", result: { ok: true } });
  });

  test("a paused gate refuses BEFORE reserving budget (a bad token still 401s first)", async () => {
    const server = gatedServer(() => ({ paused: true }));
    // Unauthenticated: auth runs before the gate, so this is 401, not 429.
    const res = await server.handle({
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({ error: { code: "unauthorized" } });
  });

  test("no gate configured → admits (behaviour-preserving)", async () => {
    const { server } = makeServer();
    const res = await req(server);
    expect(res).not.toMatchObject({ error: { code: "budget_exceeded" } });
  });
});

describe("tenancy isolation", () => {
  test("tenant-a's tokens never resolve to tenant-b's context", async () => {
    let seen: string | undefined;
    const { server } = makeServer(async ({ tenant }) => {
      seen = tenant.id;
      return { ok: true };
    });
    const tokenA = signJwt({ tenant_id: "tenant-a" }, SECRET);
    await server.handle({
      bearer: tokenA,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(seen).toBe("tenant-a");
    const tokenB = signJwt({ tenant_id: "tenant-b" }, SECRET);
    await server.handle({
      bearer: tokenB,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(seen).toBe("tenant-b");
  });
});

describe("audit log", () => {
  test("every authenticated request writes a gateway_request audit row", async () => {
    const { server, tenantA } = makeServer();
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    const log = await server.getAuditLog(tenantA);
    const rows: unknown[] = [];
    for await (const r of log.read()) rows.push(r);
    expect(rows.length).toBe(1);
  });

  test("the audit row carries method, tenantId and the token's sub claim", async () => {
    const { server, tenantA } = makeServer();
    const token = signJwt({ tenant_id: "tenant-a", sub: "user-42" }, SECRET);
    await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    const log = await server.getAuditLog(tenantA);
    const rows: Array<{ payload: { method: string; tenantId: string; sub?: string } }> = [];
    for await (const r of log.read())
      rows.push(r as { payload: { method: string; tenantId: string; sub?: string } });
    expect(rows[0]?.payload).toEqual({
      method: "runs.create",
      tenantId: "tenant-a",
      sub: "user-42",
    });
  });

  test("a token for a reserved tenant is 401 before the handler, and writes no audit row", async () => {
    let called = 0;
    const { server } = makeServer(async () => {
      called += 1;
      return { ok: true };
    });
    const home = buildTenant(HOME_RUN_TENANT, { tenantsRoot: tmp });
    const res = await server.handle({
      bearer: signJwt({ tenant_id: HOME_RUN_TENANT }, SECRET),
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({
      error: { code: "unauthorized", message: expect.stringMatching(/reserved/) },
    });
    expect(called).toBe(0);
    const rows: unknown[] = [];
    for await (const r of (await server.getAuditLog(home)).read()) rows.push(r);
    expect(rows).toEqual([]);
    // The same token on the stream path is refused alike, and opens nothing.
    let resolved = 0;
    const streaming = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      resolveRunEvents: () => {
        resolved += 1;
        return undefined;
      },
      closeGraceMs: 0,
    });
    const sub = await streaming.subscribe({
      bearer: signJwt({ tenant_id: HOME_RUN_TENANT }, SECRET),
      body: {
        protocol: PROTOCOL_VERSION,
        id: "sub-1",
        method: "runs.subscribe",
        params: { runId: "run_x" },
      },
    });
    expect(sub.status).toBe(401);
    expect(await sub.json()).toMatchObject({ error: { code: "unauthorized" } });
    expect(resolved).toBe(0);
    const streamRows: unknown[] = [];
    for await (const r of (await streaming.getAuditLog(home)).read()) streamRows.push(r);
    expect(streamRows).toEqual([]);
  });

  test("getAuditLog memoises — the same log instance is returned per tenant", async () => {
    const { server, tenantA } = makeServer();
    const first = await server.getAuditLog(tenantA);
    const second = await server.getAuditLog(tenantA);
    expect(second).toBe(first);
  });
});

describe("what a token names is checked where it enters", () => {
  /** A signed token whose claims are taken as they are, whatever their types. */
  const tokenOf = (claims: Record<string, unknown>): string =>
    signJwt(claims as unknown as JwtClaims, SECRET);
  const RUN_BODY = {
    protocol: PROTOCOL_VERSION,
    id: "1",
    method: "runs.create",
    params: { spec: "s", input: "hi" },
  };

  /** A gateway over `declared` that counts what its handler and its stream resolver see. */
  function counting(declared: readonly string[]) {
    const seen: Array<{ tenant: Tenant; sub: string | undefined }> = [];
    let resolved = 0;
    const server = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      tenantOverrides: Object.fromEntries(
        declared.map((id) => [id, buildTenant(id, { tenantsRoot: tmp })]),
      ),
      handler: async ({ tenant, sub }) => {
        seen.push({ tenant, sub });
        return { ok: true };
      },
      resolveRunEvents: () => {
        resolved += 1;
        return undefined;
      },
      closeGraceMs: 0,
    });
    return { server, seen, resolved: () => resolved };
  }

  async function auditRows(
    server: ReturnType<typeof createGatewayServer>,
    id: string,
  ): Promise<unknown[]> {
    const rows: unknown[] = [];
    const tenant = buildTenant(id, { tenantsRoot: tmp });
    for await (const row of (await server.getAuditLog(tenant)).read()) rows.push(row);
    return rows;
  }

  /** `token` is 401 with `message` on every door, and nothing behind the doors is reached. */
  async function refusedEverywhere(
    made: ReturnType<typeof counting>,
    token: string,
    message: RegExp,
  ): Promise<void> {
    const error = { code: "unauthorized", message: expect.stringMatching(message) };
    expect(await made.server.handle({ bearer: token, body: RUN_BODY })).toMatchObject({ error });
    const stream = await made.server.subscribe({ bearer: token, body: subscribeBody("run_x") });
    expect(stream.status).toBe(401);
    expect(await stream.json()).toMatchObject({ error });
    const { port, close } = await made.server.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(RUN_BODY),
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error });
    } finally {
      await close();
    }
    expect(made.seen).toEqual([]);
    expect(made.resolved()).toBe(0);
  }

  test("a sub that is not a non-empty string is 401 on every door, with no handler call and no audit row", async () => {
    for (const sub of [["alice"], { a: 1 }, 42, "", null]) {
      const made = counting(["tenant-a"]);
      await refusedEverywhere(made, tokenOf({ tenant_id: "tenant-a", sub }), /malformed sub/);
      expect(await auditRows(made.server, "tenant-a")).toEqual([]);
    }
  });

  test("a sub that is a name reaches the handler as it is, and a token without one is served", async () => {
    const made = counting(["tenant-a"]);
    for (const claims of [{ sub: "alice" }, {}]) {
      const bearer = tokenOf({ tenant_id: "tenant-a", ...claims });
      expect(await made.server.handle({ bearer, body: RUN_BODY })).toMatchObject({
        result: { ok: true },
      });
    }
    expect(made.seen.map((s) => s.sub)).toEqual(["alice", undefined]);
    expect(await auditRows(made.server, "tenant-a")).toHaveLength(2);
  });

  test("a token names a declared tenant exactly: another letter case is 401 on every door", async () => {
    for (const [id, declared] of [
      ["Tenant-A", "tenant-a"],
      ["TENANT-B", "tenant-b"],
      ["acme", "Acme"],
    ] as const) {
      const made = counting(["tenant-a", "tenant-b", "Acme"]);
      await refusedEverywhere(made, tokenOf({ tenant_id: id }), /letter case/);
      expect(await auditRows(made.server, declared)).toEqual([]);
    }
  });

  test("each declared tenant is served as itself, and an undeclared one is still served", async () => {
    const made = counting(["tenant-a", "tenant-b"]);
    for (const id of ["tenant-a", "tenant-b", "other"]) {
      const bearer = tokenOf({ tenant_id: id });
      expect(await made.server.handle({ bearer, body: RUN_BODY })).toMatchObject({
        result: { ok: true },
      });
    }
    expect(made.seen.map((s) => s.tenant)).toEqual(
      ["tenant-a", "tenant-b", "other"].map((id) => buildTenant(id, { tenantsRoot: tmp })),
    );
  });

  test("an undeclared tenant is named as its entry in the tenants root is spelled", async () => {
    mkdirSync(join(tmp, "Acme"));
    const made = counting(["tenant-a"]);
    await refusedEverywhere(made, tokenOf({ tenant_id: "acme" }), /letter case/);
    expect(readdirSync(tmp)).toEqual(["Acme"]);
    const run = { bearer: tokenOf({ tenant_id: "Acme" }), body: RUN_BODY };
    expect(await made.server.handle(run)).toMatchObject({ result: { ok: true } });
    expect(made.seen.map((s) => s.tenant)).toEqual([buildTenant("Acme", { tenantsRoot: tmp })]);
  });

  test("an undeclared tenant this process has served keeps its spelling, in every gateway on that root", async () => {
    const first = counting([]);
    const run = { bearer: tokenOf({ tenant_id: "Other" }), body: RUN_BODY };
    for (let i = 0; i < 2; i++) {
      expect(await first.server.handle(run)).toMatchObject({ result: { ok: true } });
    }
    // Nothing on disk says it: the process remembers.
    rmSync(join(tmp, "Other"), { recursive: true });
    await refusedEverywhere(counting([]), tokenOf({ tenant_id: "other" }), /letter case/);
    expect(existsSync(join(tmp, "Other")) || existsSync(join(tmp, "other"))).toBe(false);
  });

  test("two spellings of a new tenant at once: one is served, the other is 401", async () => {
    const made = counting([]);
    const answers = await Promise.all(
      ["NEW", "new"].map((tenant_id) =>
        made.server.handle({ bearer: tokenOf({ tenant_id }), body: RUN_BODY }),
      ),
    );
    expect(answers[0]).toMatchObject({ result: { ok: true } });
    expect(answers[1]).toMatchObject({ error: { code: "unauthorized" } });
    expect(made.seen.map((s) => s.tenant.id)).toEqual(["NEW"]);
  });

  test("a tenants root that is not there yet has no tenants; one that cannot be read serves only declared ones", async () => {
    const serverOn = (tenantsRoot: string) =>
      createGatewayServer({
        jwtSecret: SECRET,
        tenantsRoot,
        tenantOverrides: { "tenant-a": buildTenant("tenant-a", { tenantsRoot: tmp }) },
        handler: async ({ tenant }) => ({ served: tenant.id }),
      });
    const answerOf = (server: ReturnType<typeof serverOn>, tenant_id: string) =>
      server.handle({ bearer: tokenOf({ tenant_id }), body: RUN_BODY });
    expect(await answerOf(serverOn(join(tmp, "later")), "other")).toMatchObject({
      result: { served: "other" },
    });
    const file = join(tmp, "a-file");
    writeFileSync(file, "");
    const unreadable = serverOn(file);
    const refused = await answerOf(unreadable, "other");
    expect(refused).toMatchObject({
      error: { code: "unauthorized", message: expect.stringMatching(/cannot be checked/) },
    });
    expect(JSON.stringify(refused)).not.toContain(tmp);
    expect(await answerOf(unreadable, "tenant-a")).toMatchObject({
      result: { served: "tenant-a" },
    });
  });

  test("a tenant is looked up by its own declaration: `constructor` is an ordinary undeclared id", async () => {
    const made = counting(["tenant-a"]);
    const bearer = tokenOf({ tenant_id: "constructor" });
    expect(await made.server.handle({ bearer, body: RUN_BODY })).toMatchObject({
      result: { ok: true },
    });
    expect(made.seen.map((s) => s.tenant)).toEqual([
      buildTenant("constructor", { tenantsRoot: tmp }),
    ]);
  });
});

describe("verifyJwt — iat edge cases (forged tokens)", () => {
  test("rejects a token whose iat is in the future", () => {
    const future = Math.floor((Date.now() + 10 * 60_000) / 1000);
    const token = forgeToken(
      { alg: "HS256", typ: "JWT" },
      { tenant_id: "tenant-a", iat: future, exp: future + 60 },
      SECRET,
    );
    expect(() => verifyJwt(token, SECRET)).toThrow(/iat in the future/);
  });

  test("rejects a token whose iat is non-numeric", () => {
    const iat = Math.floor(Date.now() / 1000);
    const token = forgeToken(
      { alg: "HS256", typ: "JWT" },
      { tenant_id: "tenant-a", iat: "soon", exp: iat + 300 },
      SECRET,
    );
    expect(() => verifyJwt(token, SECRET)).toThrow(/malformed iat/);
  });

  test("rejects a body with a missing tenant_id claim", () => {
    const iat = Math.floor(Date.now() / 1000);
    const token = forgeToken({ alg: "HS256", typ: "JWT" }, { iat, exp: iat + 300 }, SECRET);
    expect(() => verifyJwt(token, SECRET)).toThrow(/missing tenant_id/);
  });

  test("rejects a token whose body is not valid JSON", () => {
    // Header is valid; body decodes to non-JSON bytes; signature matches that body.
    const b64url = (s: string): string =>
      Buffer.from(s, "utf8")
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    const headerB64 = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const bodyB64 = b64url("this-is-not-json{");
    const data = `${headerB64}.${bodyB64}`;
    const sig = createHmac("sha256", SECRET)
      .update(data)
      .digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(() => verifyJwt(`${data}.${sig}`, SECRET)).toThrow(/malformed JWT body/);
  });

  test("rejects a token whose header is not valid JSON", () => {
    const b64url = (s: string): string =>
      Buffer.from(s, "utf8")
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    const headerB64 = b64url("not-json{");
    const iat = Math.floor(Date.now() / 1000);
    const bodyB64 = b64url(JSON.stringify({ tenant_id: "tenant-a", iat, exp: iat + 300 }));
    const data = `${headerB64}.${bodyB64}`;
    const sig = createHmac("sha256", SECRET)
      .update(data)
      .digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(() => verifyJwt(`${data}.${sig}`, SECRET)).toThrow(/malformed JWT header/);
  });
});

describe("createGatewayServer — injected clock + default tenant building", () => {
  test("honours an injected now() for expiry checks", async () => {
    // Token expires at T+300s. Pin the clock past expiry; the request must 401.
    const iat = 1_000_000;
    const token = signJwt({ tenant_id: "tenant-a", iat, exp: iat + 300 }, SECRET);
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    const server = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tenantA },
      now: () => (iat + 10_000) * 1000,
    });
    const res = await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({
      error: { code: "unauthorized", message: expect.stringMatching(/expired/) },
    });
  });

  test("builds a tenant from tenantsRoot when no override is supplied", async () => {
    // No tenantOverrides → tenantFor() falls through to buildTenant(tenantsRoot).
    let seenRoot: string | undefined;
    const server = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async ({ tenant }) => {
        seenRoot = tenant.auditRoot;
        return { ok: true };
      },
    });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const res = await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({ protocol: "crewhaus.v1", id: "1" });
    expect(seenRoot?.startsWith(tmp)).toBe(true);
  });

  test("builds a tenant with the package default root when tenantsRoot is omitted", async () => {
    // Neither override nor tenantsRoot → buildTenant() uses its own default root.
    // We never write to disk here: budget is exhausted first so the handler/audit
    // never runs, keeping the test free of real filesystem side effects.
    const server = createGatewayServer({
      jwtSecret: SECRET,
      handler: async () => ({ ok: true }),
    });
    await server.recordUsage("tenant-a", { input: 10_000_000, output: 0 });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const res = await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({ error: { code: "budget_exceeded" } });
  });
});

describe("budget enforcement — output dimension + internal errors", () => {
  test("exhausted output budget → 429 budget_exceeded", async () => {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    const tinyA: Tenant = { ...tenantA, budget: { maxInputTokens: 1000, maxOutputTokens: 100 } };
    const server = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tinyA },
    });
    await server.recordUsage("tenant-a", { input: 0, output: 100 });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const res = await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({
      error: { code: "budget_exceeded", message: expect.stringMatching(/output tokens/) },
    });
  });

  test("a handler that rejects surfaces as 500 internal_error", async () => {
    const { server } = makeServer(async () => {
      throw new Error("handler boom");
    });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const res = await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({
      error: { code: "internal_error", message: "handler boom" },
    });
  });

  test("a handler that throws a non-Error value is stringified into internal_error", async () => {
    // Reject with a raw (non-Error) string to exercise the server's
    // `String(err)` branch. A plain rejected promise (rather than an `async`
    // body that `throw`s a string literal) keeps the rejection reason exactly
    // "raw string failure" without tripping useAwait / noThrowLiteral.
    const { server } = makeServer(() => Promise.reject("raw string failure"));
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const res = await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({
      error: { code: "internal_error", message: "raw string failure" },
    });
  });

  test("a GatewayServerError that is neither budget nor auth maps to 400 bad_request", async () => {
    const { server } = makeServer(async () => {
      throw new GatewayServerError("some other config problem");
    });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    const res = await server.handle({
      bearer: token,
      body: {
        protocol: "crewhaus.v1",
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "" },
      },
    });
    expect(res).toMatchObject({
      error: { code: "bad_request", message: "some other config problem" },
    });
  });
});

describe("statusFor — exhaustive wire code → HTTP status map", () => {
  test("maps every standard ErrorCode and falls back to 200", () => {
    expect(statusFor(ErrorCode.Unauthorized)).toBe(401);
    expect(statusFor(ErrorCode.Forbidden)).toBe(403);
    expect(statusFor(ErrorCode.NotFound)).toBe(404);
    expect(statusFor(ErrorCode.BadRequest)).toBe(400);
    expect(statusFor(ErrorCode.BudgetExceeded)).toBe(429);
    expect(statusFor(ErrorCode.InternalError)).toBe(500);
    expect(statusFor(ErrorCode.InputBlocked)).toBe(422);
    expect(statusFor(ErrorCode.Paused)).toBe(503);
    expect(statusFor(ErrorCode.Disabled)).toBe(503);
    expect(statusFor(ErrorCode.Unsupported)).toBe(501);
    expect(statusFor("unsupported")).toBe(501);
    // Unknown / empty codes fall through to the 200 default.
    expect(statusFor("totally_unknown_code")).toBe(200);
    expect(statusFor("")).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// runs.subscribe — SSE streaming (contract item 3).
// ---------------------------------------------------------------------------

/**
 * A scripted trace bus: a minimal `RunEventSource` whose `open` mirrors the
 * daemon's real seam (snapshot the buffer, then attach the live listener with
 * no gap). Tests script events onto it via `publish` and assert the SSE writer
 * replays the buffer then live-streams the rest; `subscriberCount` proves the
 * listener is detached on disconnect.
 */
function scriptedBus(): {
  publish: (event: unknown) => void;
  subscriberCount: () => number;
  source: RunEventSource;
} {
  const buffered: unknown[] = [];
  const listeners = new Set<(event: unknown) => void>();
  return {
    publish(event: unknown): void {
      buffered.push(event);
      for (const l of listeners) l(event);
    },
    subscriberCount: () => listeners.size,
    source: {
      open(listener: (event: unknown) => void) {
        const replay = [...buffered]; // snapshot…
        listeners.add(listener); // …then subscribe, synchronously (no gap).
        return { replay, close: (): void => void listeners.delete(listener) };
      },
    },
  };
}

type SseState = { comments: string[]; data: string[] };

/**
 * A STATEFUL SSE body reader: `until()` keeps accumulating comments/data across
 * successive calls on the same underlying reader (so "replay then a later live
 * event" is expressed as two cumulative `until` calls), and `cancel()` releases
 * the stream (client disconnect).
 */
function sseReader(res: Response): {
  until: (p: (s: SseState) => boolean, timeoutMs?: number) => Promise<SseState>;
  cancel: () => Promise<void>;
} {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const comments: string[] = [];
  const data: string[] = [];
  const drain = (): void => {
    let i: number;
    // biome-ignore lint/suspicious/noAssignInExpressions: frame-splitting loop
    while ((i = buf.indexOf("\n\n")) !== -1) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (frame.startsWith("data:")) data.push(frame.slice(5).trim());
      else if (frame.startsWith(":")) comments.push(frame.slice(1).trim());
    }
  };
  return {
    async until(predicate, timeoutMs = 2000): Promise<SseState> {
      const start = Date.now();
      for (;;) {
        drain();
        if (predicate({ comments, data })) return { comments, data };
        const remaining = timeoutMs - (Date.now() - start);
        if (remaining <= 0) throw new Error(`sse timeout: data=${JSON.stringify(data)}`);
        let r: ReadableStreamReadResult<Uint8Array>;
        try {
          r = await Promise.race([
            reader.read(),
            new Promise<never>((_, rej) => {
              const t = setTimeout(() => rej(new Error("sse-timeout")), remaining);
              (t as { unref?: () => void }).unref?.();
            }),
          ]);
        } catch {
          throw new Error(`sse timeout: data=${JSON.stringify(data)}`);
        }
        if (r.done) {
          drain();
          if (predicate({ comments, data })) return { comments, data };
          throw new Error(`sse stream ended early: data=${JSON.stringify(data)}`);
        }
        buf += decoder.decode(r.value, { stream: true });
      }
    },
    async cancel(): Promise<void> {
      await reader.cancel();
    },
  };
}

const subscribeBody = (runId: string) => ({
  protocol: PROTOCOL_VERSION,
  id: "sub-1",
  method: "runs.subscribe",
  params: { runId },
});

describe("runs.subscribe — SSE stream (contract item 3)", () => {
  function subServer(
    resolveRunEvents: Parameters<typeof createGatewayServer>[0]["resolveRunEvents"],
    extra: Partial<Parameters<typeof createGatewayServer>[0]> = {},
  ): ReturnType<typeof createGatewayServer> {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    const tenantB = buildTenant("tenant-b", { tenantsRoot: tmp });
    return createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tenantA, "tenant-b": tenantB },
      resolveRunEvents,
      sseHeartbeatMs: 60_000, // no heartbeat interference unless a test wants it
      // A graceful `Bun.serve` stop never resolves while an SSE response is
      // open (measured on Bun 1.3.14, even after the client cancels its
      // reader), so these fixtures skip straight to the forced close instead
      // of paying the production grace on teardown.
      closeGraceMs: 0,
      ...extra,
    });
  }

  test("replays the buffered events then live-streams new ones (scripted bus)", async () => {
    const bus = scriptedBus();
    bus.publish({ kind: "turn_start", turn: 1 });
    bus.publish({ kind: "model_request", model: "m", messageCount: 1 });
    const server = subServer(() => bus.source);
    const res = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a" }, SECRET),
      body: subscribeBody("run_x"),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const r = sseReader(res);
    try {
      // Replay: the two buffered events arrive after the `: open` comment.
      const replayed = await r.until((s) => s.data.length >= 2);
      expect(replayed.comments).toContain("open");
      expect(JSON.parse(replayed.data[0] ?? "{}")).toEqual({ kind: "turn_start", turn: 1 });
      expect(JSON.parse(replayed.data[1] ?? "{}")).toMatchObject({ kind: "model_request" });
      // Live: an event published AFTER the subscribe streams straight through.
      bus.publish({ kind: "turn_end", turn: 1, durationMs: 5 });
      const live = await r.until((s) => s.data.length >= 3);
      expect(JSON.parse(live.data[2] ?? "{}")).toEqual({
        kind: "turn_end",
        turn: 1,
        durationMs: 5,
      });
    } finally {
      await r.cancel();
    }
  });

  test("no event is dropped or duplicated across the replay→live boundary", async () => {
    const bus = scriptedBus();
    bus.publish({ n: 0 });
    const server = subServer(() => bus.source);
    const res = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a" }, SECRET),
      body: subscribeBody("run_x"),
    });
    const r = sseReader(res);
    try {
      bus.publish({ n: 1 });
      bus.publish({ n: 2 });
      const got = await r.until((s) => s.data.length >= 3);
      expect(got.data.map((d) => (JSON.parse(d) as { n: number }).n)).toEqual([0, 1, 2]);
    } finally {
      await r.cancel();
    }
  });

  test("client disconnect (signal abort) unsubscribes the listener and clears the stream", async () => {
    const bus = scriptedBus();
    const server = subServer(() => bus.source);
    const ac = new AbortController();
    const res = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a" }, SECRET),
      body: subscribeBody("run_x"),
      signal: ac.signal,
    });
    // The stream's start() ran during construction → the listener is attached.
    expect(bus.subscriberCount()).toBe(1);
    ac.abort(); // client vanished
    expect(bus.subscriberCount()).toBe(0); // teardown detached it synchronously
    // Draining the (now closing) body must not throw.
    await (res.body as ReadableStream<Uint8Array>).getReader().cancel();
  });

  test("reader.cancel() also tears the subscription down", async () => {
    const bus = scriptedBus();
    const server = subServer(() => bus.source);
    const res = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a" }, SECRET),
      body: subscribeBody("run_x"),
    });
    expect(bus.subscriberCount()).toBe(1);
    await (res.body as ReadableStream<Uint8Array>).getReader().cancel();
    expect(bus.subscriberCount()).toBe(0);
  });

  test("emits heartbeat comment frames on the configured cadence", async () => {
    const bus = scriptedBus();
    const server = subServer(() => bus.source, { sseHeartbeatMs: 25 });
    const res = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a" }, SECRET),
      body: subscribeBody("run_x"),
    });
    const r = sseReader(res);
    try {
      const got = await r.until((s) => s.comments.includes("heartbeat"), 2000);
      expect(got.comments).toContain("heartbeat");
    } finally {
      await r.cancel();
    }
  });

  test("missing bearer → 401 JSON error (no stream)", async () => {
    const bus = scriptedBus();
    const server = subServer(() => bus.source);
    const res = await server.subscribe({ body: subscribeBody("run_x") });
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
    expect(bus.subscriberCount()).toBe(0); // never opened a subscription
  });

  test("expired token → 401 JSON error", async () => {
    const bus = scriptedBus();
    const server = subServer(() => bus.source);
    const exp = Math.floor((Date.now() - 60_000) / 1000);
    const res = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a", exp }, SECRET),
      body: subscribeBody("run_x"),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      error: { code: "unauthorized", message: expect.stringMatching(/expired/) },
    });
  });

  test("invalid subscribe params (empty runId) → 400 JSON error", async () => {
    const bus = scriptedBus();
    const server = subServer(() => bus.source);
    const res = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a" }, SECRET),
      body: {
        protocol: PROTOCOL_VERSION,
        id: "sub-1",
        method: "runs.subscribe",
        params: { runId: "" },
      },
    });
    expect(res.status).toBe(400);
    // The envelope id is unrecoverable when decode itself fails (matches the
    // JSON request/reply path) → it stays "?".
    expect(await res.json()).toMatchObject({
      id: "?",
      error: {
        code: "bad_request",
        message: expect.stringMatching(/invalid params for runs.subscribe/),
      },
    });
  });

  test("server with no resolver → 404 (streaming unsupported)", async () => {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    const server = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tenantA },
    });
    const res = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a" }, SECRET),
      body: subscribeBody("run_x"),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
  });

  test("unknown runId → 404 (resolver returns undefined)", async () => {
    const server = subServer(() => undefined);
    const res = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a" }, SECRET),
      body: subscribeBody("run_missing"),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: { code: "not_found", message: expect.stringMatching(/no such run: run_missing/) },
    });
  });

  test("tenant fence: tenant-b cannot stream tenant-a's run (404), tenant-a can (200)", async () => {
    const bus = scriptedBus();
    // The resolver models the daemon's tenant-fenced registry: run_a belongs to
    // tenant-a only.
    const owners: Record<string, string> = { run_a: "tenant-a" };
    const server = subServer(({ runId, tenant }) =>
      owners[runId] === tenant.id ? bus.source : undefined,
    );
    const asB = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-b" }, SECRET),
      body: subscribeBody("run_a"),
    });
    expect(asB.status).toBe(404); // cross-tenant is indistinguishable from unknown
    const asA = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a" }, SECRET),
      body: subscribeBody("run_a"),
    });
    expect(asA.status).toBe(200);
    await (asA.body as ReadableStream<Uint8Array>).getReader().cancel();
  });

  test("the subscribe request writes a best-effort audit row", async () => {
    const bus = scriptedBus();
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    const server = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tenantA },
      resolveRunEvents: () => bus.source,
      sseHeartbeatMs: 60_000,
    });
    const res = await server.subscribe({
      bearer: signJwt({ tenant_id: "tenant-a", sub: "user-9" }, SECRET),
      body: subscribeBody("run_audited"),
    });
    await (res.body as ReadableStream<Uint8Array>).getReader().cancel();
    const log = await server.getAuditLog(tenantA);
    const rows: Array<{ kind: string; payload: { method: string; runId: string; sub?: string } }> =
      [];
    for await (const r of log.read())
      rows.push(r as { kind: string; payload: { method: string; runId: string; sub?: string } });
    const sub = rows.find((r) => r.payload.method === "runs.subscribe");
    expect(sub?.payload).toMatchObject({
      method: "runs.subscribe",
      runId: "run_audited",
      sub: "user-9",
    });
  });

  test("end-to-end over real HTTP: POST runs.subscribe streams text/event-stream", async () => {
    const bus = scriptedBus();
    bus.publish({ kind: "turn_start", turn: 1 });
    const server = subServer(() => bus.source);
    const { port, close } = await server.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signJwt({ tenant_id: "tenant-a" }, SECRET)}`,
        },
        body: JSON.stringify(subscribeBody("run_http")),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      const r = sseReader(res);
      try {
        const replayed = await r.until((s) => s.data.length >= 1);
        expect(JSON.parse(replayed.data[0] ?? "{}")).toEqual({ kind: "turn_start", turn: 1 });
        bus.publish({ kind: "turn_end", turn: 1, durationMs: 3 });
        const live = await r.until((s) => s.data.length >= 2);
        expect(JSON.parse(live.data[1] ?? "{}")).toMatchObject({ kind: "turn_end" });
      } finally {
        await r.cancel();
      }
    } finally {
      await close();
    }
  });

  test("real HTTP: a runs.subscribe with a bad token returns 401 (not a stream)", async () => {
    const bus = scriptedBus();
    const server = subServer(() => bus.source);
    const { port, close } = await server.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}`, {
        method: "POST",
        headers: { "content-type": "application/json" }, // no Authorization
        body: JSON.stringify(subscribeBody("run_http")),
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
    } finally {
      await close();
    }
  });
});

describe("listen — real Bun.serve HTTP surface (loopback)", () => {
  /** Start the daemon on an ephemeral loopback port and return a teardown. */
  async function withHttp(
    server: ReturnType<typeof createGatewayServer>,
    fn: (base: string) => Promise<void>,
  ): Promise<void> {
    const { port, close } = await server.listen(0);
    expect(typeof port).toBe("number");
    expect(port).toBeGreaterThan(0);
    try {
      await fn(`http://127.0.0.1:${port}`);
    } finally {
      await close();
    }
  }

  test("authenticated POST returns 200 with the success envelope", async () => {
    const { server } = makeServer(async ({ tenant }) => ({
      runId: "run_h",
      sessionId: "sess_h",
      tenantId: tenant.id,
    }));
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    await withHttp(server, async (base) => {
      const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          protocol: PROTOCOL_VERSION,
          id: "1",
          method: "runs.create",
          params: { spec: "s", input: "hi" },
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        protocol: PROTOCOL_VERSION,
        id: "1",
        result: { runId: "run_h", sessionId: "sess_h", tenantId: "tenant-a" },
      });
    });
  });

  test("missing Authorization header returns 401", async () => {
    const { server } = makeServer();
    await withHttp(server, async (base) => {
      const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocol: PROTOCOL_VERSION,
          id: "1",
          method: "runs.create",
          params: { spec: "s", input: "" },
        }),
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
    });
  });

  test("a non-Bearer Authorization scheme is treated as no token (401)", async () => {
    const { server } = makeServer();
    await withHttp(server, async (base) => {
      const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Basic abc123" },
        body: JSON.stringify({
          protocol: PROTOCOL_VERSION,
          id: "1",
          method: "runs.create",
          params: { spec: "s", input: "" },
        }),
      });
      expect(res.status).toBe(401);
    });
  });

  test("an authenticated non-JSON body returns 400", async () => {
    // The bearer is checked before the body is read (body-before-auth.test.ts
    // holds the case without one), so this needs a token that verifies.
    const { server } = makeServer();
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    await withHttp(server, async (base) => {
      const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: "}{ not json",
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: { code: "bad_request", message: expect.stringMatching(/must be JSON/) },
      });
    });
  });

  test("an over-budget request returns HTTP 429", async () => {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    const tinyA: Tenant = { ...tenantA, budget: { maxInputTokens: 50, maxOutputTokens: 50 } };
    const server = createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tinyA },
    });
    await server.recordUsage("tenant-a", { input: 50, output: 0 });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    await withHttp(server, async (base) => {
      const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          protocol: PROTOCOL_VERSION,
          id: "1",
          method: "runs.create",
          params: { spec: "s", input: "" },
        }),
      });
      expect(res.status).toBe(429);
    });
  });

  /**
   * This machine's own non-loopback IPv4, or undefined when it has none.
   *
   * The bind tests below need an address that is NOT loopback but IS this
   * host, because that is the only way to tell a loopback bind from a
   * wildcard one from inside a single process.
   */
  const ownLanAddress = (): string | undefined => {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        const family = entry.family as string | number;
        if ((family === "IPv4" || family === 4) && !entry.internal) return entry.address;
      }
    }
    return undefined;
  };

  const reachable = async (url: string): Promise<boolean> => {
    try {
      await fetch(url, { signal: AbortSignal.timeout(2500) });
      return true;
    } catch {
      return false;
    }
  };

  test("a loopback host argument is honoured — the bind really is loopback-only", async () => {
    // The sibling test below fetches the SAME address it bound, so it passes
    // whether the bind is loopback or wildcard. That hole let
    // `target-managed` ship a daemon whose only listener — `/healthz`
    // included — was unreachable from outside its own container, while the
    // in-container healthcheck stayed green. Discriminating needs a second
    // address that still belongs to this machine.
    const lan = ownLanAddress();
    if (lan === undefined) {
      // A machine with no routable interface cannot tell the two binds
      // apart. Say so rather than passing silently.
      console.warn(
        "skipped: this machine has no non-loopback IPv4 to test a wildcard bind against",
      );
      return;
    }
    const { server } = makeServer();
    const { port, close } = await server.listen(0, "127.0.0.1");
    try {
      expect(await reachable(`http://127.0.0.1:${port}`)).toBe(true);
      expect(await reachable(`http://${lan}:${port}`)).toBe(false);
    } finally {
      await close();
    }
  });

  test("a wildcard host argument is honoured — the bind reaches this machine's own address", async () => {
    const lan = ownLanAddress();
    if (lan === undefined) {
      console.warn(
        "skipped: this machine has no non-loopback IPv4 to test a wildcard bind against",
      );
      return;
    }
    const { server } = makeServer();
    const { port, close } = await server.listen(0, "0.0.0.0");
    try {
      expect(await reachable(`http://127.0.0.1:${port}`)).toBe(true);
      expect(await reachable(`http://${lan}:${port}`)).toBe(true);
    } finally {
      await close();
    }
  });

  test("the default is loopback — widening is the CALLER's decision", async () => {
    // Every caller that must be reachable has to pass a host. Keeping the
    // library default narrow is what makes forgetting it fail closed rather
    // than open; `target-managed` passes `HOST` for exactly this reason.
    const lan = ownLanAddress();
    if (lan === undefined) {
      console.warn(
        "skipped: this machine has no non-loopback IPv4 to test the default bind against",
      );
      return;
    }
    const { server } = makeServer();
    const { port, close } = await server.listen(0);
    try {
      expect(await reachable(`http://127.0.0.1:${port}`)).toBe(true);
      expect(await reachable(`http://${lan}:${port}`)).toBe(false);
    } finally {
      await close();
    }
  });

  test("binds on an explicit host argument", async () => {
    const { server } = makeServer();
    const { port, close } = await server.listen(0, "127.0.0.1");
    try {
      const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
      const res = await fetch(`http://127.0.0.1:${port}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          protocol: PROTOCOL_VERSION,
          id: "1",
          method: "runs.create",
          params: { spec: "s", input: "" },
        }),
      });
      expect(res.status).toBe(200);
    } finally {
      await close();
    }
  });
});

/**
 * `publicGate` — the seam crewhaus.control.v1 uses to put a bare, state-free
 * `GET /healthz` on the PUBLIC port and to shed intake with 503 + Retry-After
 * once a drain has been requested. Control routes themselves are never served
 * here: they live on their own loopback-bound port.
 */
describe("publicGate (crewhaus.control.v1 on the public port)", () => {
  async function withHttp(
    server: ReturnType<typeof createGatewayServer>,
    fn: (base: string) => Promise<void>,
  ): Promise<void> {
    const { port, close } = await server.listen(0);
    try {
      await fn(`http://127.0.0.1:${port}`);
    } finally {
      await close();
    }
  }

  function gated(gate: (req: Request) => Response | undefined) {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    return createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async () => ({ ok: true }),
      tenantOverrides: { "tenant-a": tenantA },
      publicGate: gate,
    });
  }

  test("a gate Response short-circuits before the body is even read", async () => {
    const server = gated((req) =>
      new URL(req.url).pathname === "/healthz"
        ? Response.json({ ok: true }, { status: 200 })
        : undefined,
    );
    await withHttp(server, async (base) => {
      const res = await fetch(`${base}/healthz`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    });
  });

  test("a draining gate sheds every other request with 503 + Retry-After", async () => {
    const server = gated((req) =>
      new URL(req.url).pathname === "/healthz"
        ? Response.json({ ok: true })
        : Response.json({ error: "draining" }, { status: 503, headers: { "retry-after": "15" } }),
    );
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    await withHttp(server, async (base) => {
      const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          protocol: PROTOCOL_VERSION,
          id: "1",
          method: "runs.create",
          params: { spec: "s", input: "hi" },
        }),
      });
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("15");
      // …while liveness keeps answering, or a PaaS reaps the process mid-drain.
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    });
  });

  test("returning undefined falls through — a gateway without a control plane is unchanged", async () => {
    let consulted = 0;
    const server = gated(() => {
      consulted += 1;
      return undefined;
    });
    const token = signJwt({ tenant_id: "tenant-a" }, SECRET);
    await withHttp(server, async (base) => {
      const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          protocol: PROTOCOL_VERSION,
          id: "1",
          method: "runs.cancel",
          params: { runId: "run_1" },
        }),
      });
      expect(res.status).toBe(200);
      expect(consulted).toBe(1);
    });
  });
});

describe("listen().close() — the drain contract (M2 review)", () => {
  /** A handler that takes `ms` to answer, standing in for a real turn. */
  /**
   * `onStart` fires once the turn is genuinely in flight, and `onFinish` once
   * the handler has returned.
   *
   * Both exist so the drain tests below can wait for a FACT instead of
   * sleeping. "Sleep 50ms and assume the request reached the handler" is a bet
   * on the runner, and a drain test that loses that bet closes an empty server
   * and still passes — proving nothing at all.
   */
  type SlowHooks = { readonly onStart?: () => void; readonly onFinish?: () => void };

  function slowServer(
    ms: number,
    closeGraceMs?: number,
    hooks: SlowHooks = {},
  ): ReturnType<typeof createGatewayServer> {
    const tenantA = buildTenant("tenant-a", { tenantsRoot: tmp });
    return createGatewayServer({
      jwtSecret: SECRET,
      tenantsRoot: tmp,
      handler: async ({ tenant }) => {
        hooks.onStart?.();
        await Bun.sleep(ms);
        hooks.onFinish?.();
        return { runId: "run_slow", tenantId: tenant.id };
      },
      tenantOverrides: { "tenant-a": tenantA },
      ...(closeGraceMs !== undefined ? { closeGraceMs } : {}),
    });
  }

  function submit(base: string): Promise<Response> {
    return fetch(base, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${signJwt({ tenant_id: "tenant-a" }, SECRET)}`,
      },
      body: JSON.stringify({
        protocol: PROTOCOL_VERSION,
        id: "1",
        method: "runs.create",
        params: { spec: "s", input: "hi" },
      }),
    });
  }

  test("close() waits for an in-flight turn instead of resolving instantly", async () => {
    // WHAT IS BEING PINNED IS AN ORDER, NOT A DURATION. The contract is that
    // close() does not resolve while a turn is still running; how many
    // milliseconds that takes is the runner's business. The earlier version
    // compared stopwatch readings (closedAt >= HANDLER_MS * 0.7, and
    // closedAt >= respondedAt - 50) and failed on a loaded CI runner while
    // passing on every local attempt — it was measuring the machine. The
    // order is now recorded directly and the clock is never read.
    const order: string[] = [];
    let started: () => void = () => undefined;
    const inHandler = new Promise<void>((resolve) => {
      started = resolve;
    });
    const server = slowServer(200, undefined, {
      onStart: () => started(),
      onFinish: () => order.push("turn-finished"),
    });
    const { port, close } = await server.listen(0);
    let body: unknown;
    const inFlight = submit(`http://127.0.0.1:${port}`).then(async (res) => {
      body = await res.json();
    });
    // Wait for the turn to BE in flight rather than betting 50ms that it is.
    await inHandler;
    await close();
    order.push("close-resolved");
    await inFlight;
    // Without the await inside closeGracefully, "close-resolved" lands first:
    // the drain would call exit(0) there and the tenant's turn would die
    // mid-flight.
    expect(order).toEqual(["turn-finished", "close-resolved"]);
    expect(body).toMatchObject({ result: { runId: "run_slow" } });
  });

  test("close() is BOUNDED — a wedged connection cannot hold the drain open forever", async () => {
    // graceMs 0 is the degenerate bound: force immediately. The guarantee is
    // that close() returns WITHOUT waiting for what is still attached, which
    // is again an order rather than a duration — the old `< 200ms` bound was
    // the same bet on the runner as the test above.
    const order: string[] = [];
    let started: () => void = () => undefined;
    const inHandler = new Promise<void>((resolve) => {
      started = resolve;
    });
    const server = slowServer(400, 0, {
      onStart: () => started(),
      onFinish: () => order.push("turn-finished"),
    });
    const { port, close } = await server.listen(0);
    const inFlight = submit(`http://127.0.0.1:${port}`).catch(() => undefined);
    await inHandler;
    await close();
    order.push("close-resolved");
    // close() did not wait for the turn: it is first, and on a bound that
    // waited it would be second.
    expect(order[0]).toBe("close-resolved");
    await inFlight;
  });
});
