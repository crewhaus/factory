/**
 * Installation mode: a binding's lease is the only credential, lent for its own
 * repository, its own API origin and the permissions it holds, and refused before any
 * request otherwise.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CodehostLease,
  GITHUB_SERVER,
  LEASE_DIR,
  OPERATION_NEEDS,
  codehostServerOf,
  githubApiBaseOf,
  leaseCredentialProvider,
  leasePathOf,
  otherServerOf,
  readLease,
  refreshVerb,
  serverHolds,
  shellWord,
} from "./credentials";
import {
  CODEHOST_TOOLS,
  __setPrivateHostsAllowedForTest,
  _resetCodehostConfig,
  prCreate,
  prList,
  rateLimitStatus,
} from "./index";
import { CodehostPermissionError, buildCodehostConfig } from "./net";

// A token shape built from parts, so no scanner reads it as a real one.
const TOKEN = ["ghs", "lease", "4e2a91b0c7d3"].join("_");
const NOW = Date.parse("2026-12-09T12:00:00.000Z");

let server: ReturnType<typeof Bun.serve>;
let origin = "";
let requests: { path: string; auth: string | null }[] = [];
let dir = "";
let cwd = "";
const made: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      requests.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") });
      return Response.json([]);
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  dir = realpathSync(mkdtempSync(join(tmpdir(), "codehost-lease-")));
  made.push(dir);
  cwd = process.cwd();
  process.chdir(dir);
  __setPrivateHostsAllowedForTest(true);
});

afterEach(() => {
  process.chdir(cwd);
  __setPrivateHostsAllowedForTest(false);
  _resetCodehostConfig();
});

function lease(over: Partial<CodehostLease> = {}): CodehostLease {
  return {
    v: 1,
    binding: "app",
    connection: "con_01hzx3k8m2v7q9w4r6t1y5z0ab",
    repo: "acme/widget",
    repoId: 77,
    installation: "con_01hzx3k8m2v7q9w4r6t1y5z0ac",
    host: "127.0.0.1",
    apiBase: origin,
    permissions: { metadata: "read", contents: "read", pull_requests: "read" },
    issuedAt: new Date(NOW).toISOString(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    token: TOKEN,
    ...over,
  };
}

function plant(value: unknown, binding = "app"): void {
  mkdirSync(join(dir, LEASE_DIR), { recursive: true });
  writeFileSync(join(dir, leasePathOf(binding)), JSON.stringify(value));
}

const toolConfig = () => ({
  allowed_origins: [origin],
  base_url: origin,
  installation: { binding: "app" },
});
const run = async (tool: typeof prList, input: Record<string, unknown>): Promise<string> =>
  String(await tool.execute(input, { toolConfig: toolConfig() } as never));

describe("installation mode", () => {
  test("a fresh lease is sent for its own repository", async () => {
    plant(lease());
    await run(prList, { owner: "acme", repo: "widget" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.auth).toBe(`Bearer ${TOKEN}`);
  });

  test("an expired or absent lease names the refresh command, and nothing is sent", async () => {
    const absent = await run(prList, { owner: "acme", repo: "widget" });
    expect(absent).toContain("crewhaus github refresh --harness");
    plant(lease({ expiresAt: new Date(Date.now() - 1000).toISOString() }));
    const expired = await run(prList, { owner: "acme", repo: "widget" });
    expect(expired).toContain("expired");
    expect(expired).toContain("crewhaus github refresh");
    expect(requests).toEqual([]);
  });

  test("an unmet need names the permission, and nothing is sent", async () => {
    plant(lease());
    const out = await run(prCreate, {
      owner: "acme",
      repo: "widget",
      title: "t",
      head: "crewhaus/x",
      base: "main",
    });
    expect(out).toContain("pull_requests: write");
    expect(requests).toEqual([]);
  });

  test("another repository, or a call naming none, is refused before any request", async () => {
    plant(lease());
    expect(await run(prList, { owner: "acme", repo: "other" })).toContain("acme/widget only");
    expect(await run(rateLimitStatus, {})).toContain("token_env");
    expect(await run(prList, { owner: "acme", repo: "widget", tokenEnv: "X" })).toContain(
      "names no tokenEnv",
    );
    expect(requests).toEqual([]);
  });

  test("a lease answers only for its own API origin", async () => {
    plant(lease({ apiBase: "https://ghe.example.com/api/v3", host: "ghe.example.com" }));
    expect(await run(prList, { owner: "acme", repo: "widget" })).toContain("ghe.example.com only");
    expect(requests).toEqual([]);
    const provider = leaseCredentialProvider({ harnessDir: dir, binding: "app" });
    // An Enterprise Server's API base carries a path; the origin is what is compared.
    expect(
      await provider({ origins: ["https://ghe.example.com"], repo: "acme/widget" }),
    ).toMatchObject({ ok: true });
    expect(await provider({ origins: [GITHUB_SERVER.api], repo: "acme/widget" })).toMatchObject({
      ok: false,
      why: "other_server",
    });
  });

  test("a link at the lease's name is never read", async () => {
    const outside = join(dir, "outside.json");
    writeFileSync(outside, JSON.stringify(lease()));
    mkdirSync(join(dir, LEASE_DIR), { recursive: true });
    symlinkSync(outside, join(dir, leasePathOf("app")));
    expect(readLease(dir, "app").state).toBe("unreadable");
    expect(await run(prList, { owner: "acme", repo: "widget" })).toContain(
      "could not be read: A lease is a file. Run: crewhaus github refresh --harness",
    );
    expect(requests).toEqual([]);
  });

  test("a lease never issued, one that cannot be read and one that ran out are told apart", async () => {
    const provider = leaseCredentialProvider({ harnessDir: dir, binding: "app", now: () => NOW });
    const ask = () => provider({ origins: [origin], repo: "acme/widget" });
    expect(await ask()).toMatchObject({
      why: "absent",
      message: `GitHub access for app has not been issued yet. Run: crewhaus github refresh --harness ${shellWord(dir)}`,
    });
    mkdirSync(join(dir, LEASE_DIR), { recursive: true });
    writeFileSync(join(dir, leasePathOf("app")), "{");
    expect(await ask()).toMatchObject({
      why: "unreadable",
      message: `GitHub access for app could not be read: The lease is not one this version reads. Run: crewhaus github refresh --harness ${shellWord(dir)}`,
    });
    plant(lease({ expiresAt: new Date(NOW).toISOString() }));
    expect(await ask()).toMatchObject({
      why: "expired",
      message: `GitHub access for app expired. Run: crewhaus github refresh --harness ${shellWord(dir)}`,
    });
  });

  test("a lease is lent for its server's API and git together, and for no mix of servers", async () => {
    const provider = leaseCredentialProvider({ harnessDir: dir, binding: "app", now: () => NOW });
    const ask = (...origins: string[]) => provider({ origins, repo: "acme/widget" });
    plant(lease({ apiBase: GITHUB_SERVER.api, host: "github.com" }));
    expect(await ask(GITHUB_SERVER.api, GITHUB_SERVER.git)).toMatchObject({ ok: true });
    for (const origins of [
      [GITHUB_SERVER.api, "https://other.example"],
      ["https://other.example", GITHUB_SERVER.git],
      [GITHUB_SERVER.api, "https://github.com.other.example"],
      [GITHUB_SERVER.api, "http://github.com"],
      [GITHUB_SERVER.api, "https://github.com:8443"],
      [GITHUB_SERVER.api, "not a url"],
      [],
    ]) {
      expect(await ask(...origins)).toMatchObject({ ok: false, why: "other_server" });
    }
    plant(lease({ apiBase: "https://ghe.example.com/api/v3", host: "ghe.example.com" }));
    expect(await ask("https://ghe.example.com", "https://ghe.example.com")).toMatchObject({
      ok: true,
    });
    expect(await ask("https://ghe.example.com", GITHUB_SERVER.git)).toMatchObject({
      why: "other_server",
    });
  });

  test("a missing write permission names the command that binds for proposals; a missing read one does not", async () => {
    plant(lease());
    const need = (needs: Parameters<typeof leaseCredentialProvider>[0]["needs"]) =>
      leaseCredentialProvider({ harnessDir: dir, binding: "app", now: () => NOW, needs })({
        origins: [origin],
        repo: "acme/widget",
      });
    expect(await need(["pull_requests:write"])).toMatchObject({
      why: "permission_missing",
      message: `This needs pull_requests: write, which app's access does not include. If it is bound to read, bind it for proposals: crewhaus repo bind app ${lease().connection} --scope propose`,
    });
    expect(await need(["checks:read"])).toMatchObject({
      why: "permission_missing",
      message: "This needs checks: read, which app's access does not include.",
    });
  });

  test("the provider's refusals say why, on a fake clock", async () => {
    plant(lease({ expiresAt: new Date(NOW + 30 * 60 * 1000).toISOString() }));
    const at = (ms: number) =>
      leaseCredentialProvider({
        harnessDir: dir,
        binding: "app",
        needs: ["contents:write"],
        now: () => ms,
      })({ origins: [origin], repo: "acme/widget" });
    expect(await at(NOW + 31 * 60 * 1000)).toMatchObject({ ok: false, why: "expired" });
    expect(await at(NOW)).toMatchObject({ ok: false, why: "permission_missing" });
  });
});

describe("installation mode's configuration", () => {
  test("it stands alone: a variable, a variable list or GitLab beside it fails at boot", () => {
    expect(buildCodehostConfig(toolConfig()).installation).toEqual({ binding: "app" });
    for (const extra of [{ token_env: "T" }, { token_envs: ["T"] }, { host: "gitlab" }]) {
      expect(() => buildCodehostConfig({ ...toolConfig(), ...extra })).toThrow(
        CodehostPermissionError,
      );
    }
    expect(() =>
      buildCodehostConfig({ ...toolConfig(), installation: { binding: "Not A Name" } }),
    ).toThrow("tool_config.codehost.installation");
  });

  test("every codehost tool has its row of needs", () => {
    expect(Object.keys(OPERATION_NEEDS).sort()).toEqual(CODEHOST_TOOLS.map((t) => t.name).sort());
  });

  test("an Enterprise Server's API base carries its path", () => {
    expect(githubApiBaseOf("github.com")).toBe(GITHUB_SERVER.api);
    expect(githubApiBaseOf("ghe.example.com")).toBe("https://ghe.example.com/api/v3");
  });

  test("the two origins of a server are known from either of them", () => {
    const tenant = { api: "https://api.acme.ghe.com", git: "https://acme.ghe.com" };
    for (const server of [GITHUB_SERVER, tenant]) {
      for (const at of [server.api, server.git]) {
        expect(codehostServerOf(at)).toEqual(server);
        expect(githubApiBaseOf(new URL(at).host)).toBe(server.api);
        expect(serverHolds(at, [server.api, server.git])).toBe(true);
      }
    }
    // Another company's, another scheme and a look-alike are servers of their own.
    for (const other of [
      "https://other.ghe.com",
      "http://acme.ghe.com",
      "https://api.acme.ghe.com.example.com",
      "https://ghe.com",
    ]) {
      expect(serverHolds(tenant.api, [other])).toBe(false);
      expect(serverHolds(other, [tenant.git])).toBe(false);
    }
  });
});

describe("the server a connection names", () => {
  test("is said by its web address when it is not GitHub's own", () => {
    for (const own of [
      {},
      { apiOrigin: GITHUB_SERVER.api },
      { apiOrigin: GITHUB_SERVER.git },
      { apiOrigin: "https://API.github.com:443/" },
      { host: "github.com" },
    ]) {
      expect(otherServerOf(own)).toBeUndefined();
    }
    for (const [named, server] of [
      [{ apiOrigin: "https://ghe.example.com" }, "https://ghe.example.com"],
      [{ host: "ghe.example.com" }, "https://ghe.example.com"],
      [{ apiOrigin: "https://api.acme.ghe.com" }, "https://acme.ghe.com"],
      [{ apiOrigin: "http://github.com" }, "http://github.com"],
      [{ apiOrigin: "github" }, "github"],
    ] as const) {
      expect(otherServerOf(named)).toBe(server);
    }
  });
});

describe("a command a message prints", () => {
  test("holds each word as it is, or quoted so that a shell reads one word", () => {
    for (const plain of [
      "hrn_0123456789abcdef",
      "--confirm",
      "/srv/agents/triage",
      "acme/widgets",
    ]) {
      expect(shellWord(plain, "linux")).toBe(plain);
      expect(shellWord(plain, "win32")).toBe(plain);
    }
    expect(shellWord("CrewHaus for acme", "darwin")).toBe("'CrewHaus for acme'");
    expect(shellWord("it's $(here)", "linux")).toBe("'it'\\''s $(here)'");
    expect(shellWord("", "linux")).toBe("''");
    expect(shellWord("C:\\agents\\triage", "win32")).toBe("C:\\agents\\triage");
    expect(shellWord("C:\\My Agents", "win32")).toBe('"C:\\My Agents"');
    expect(refreshVerb("/srv/my agents")).toContain(`--harness ${shellWord("/srv/my agents")}`);
    expect(refreshVerb("/srv/my agents")).not.toContain("--harness /srv/my agents");
  });
});
