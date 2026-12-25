/**
 * `crewhaus login` and `crewhaus logout` against an in-process Home, with an injected
 * keychain: the code is shown, a member allows it, the sealed token is kept and used by
 * `crewhaus api --server`, and logout revokes it there. Plain HTTP to another computer is
 * refused before anything is sent.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loadAccessSnapshot, openDeviceRequests } from "@crewhaus/access-control";
import { PROTOCOL_HEADER, PROTOCOL_ID } from "@crewhaus/control-contract";
import { signInFromBootLink } from "../../../packages/hangar-server/src/__test__/browser";
import { type TestServer, bootTestServer } from "../../../packages/hangar-server/src/testkit";
import { runApiCommand } from "./api-cmd";
import { runLoginCommand } from "./login-cmd";
import { runLogoutCommand } from "./logout-cmd";
import { type SecretsStore, remoteOriginOf, remoteStore } from "./remote-homes";

function memorySecrets(): SecretsStore {
  const kept = new Map<string, string>();
  return {
    get: async (name) => kept.get(name) ?? null,
    set: async (name, value) => {
      kept.set(name, value);
    },
    delete: async (name) => kept.delete(name),
  };
}

let t: TestServer;
let env: Record<string, string>;
let owner: string;
/** Home's clock, moved by hand past each poll interval. */
let offset = 0;

beforeAll(async () => {
  t = bootTestServer({ now: () => Date.now() + offset });
  await signInFromBootLink(t.fetchRaw, t.server.bootPath as string);
  const read = loadAccessSnapshot(t.hangarRoot);
  owner = read.state === "present" ? (read.snapshot.owner as string) : "";
  env = { CREWHAUS_HANGAR_ROOT: t.hangarRoot, CREWHAUS_REGISTRY_ROOT: t.registryRoot };
}, 60_000);

afterAll(async () => {
  await t?.stop();
});

describe("crewhaus login", () => {
  test("a code round trip keeps the token; api --server uses it; logout revokes it", async () => {
    const secrets = memorySecrets();
    const origin = new URL(t.server.url).origin;
    let shown = "";
    let allowed = false;
    const login = await runLoginCommand(["--server", origin], {
      env,
      secrets,
      stdout: (text) => {
        shown += text;
      },
      // Each wait: the member allows it once, and Home's clock moves past the interval.
      sleep: async () => {
        offset += 6_000;
        if (allowed) return;
        const code = /enter this code: ([A-Z]{4}-[A-Z]{4})/.exec(shown)?.[1];
        if (code === undefined) throw new Error(`no code shown: ${shown}`);
        const decided = await openDeviceRequests(t.hangarRoot).decide({
          caller: owner,
          code,
          choice: "allow",
        });
        if (!decided.ok) throw new Error(decided.reason);
        allowed = true;
      },
    });
    expect(login.exitCode).toBe(0);
    expect(shown).toContain(`${origin}/#/device`);
    const kept = await remoteStore(t.hangarRoot, secrets).read(origin);
    expect(kept?.token.startsWith("chp_")).toBe(true);
    expect(kept?.credentialRef?.startsWith("crd_")).toBe(true);

    const me = await runApiCommand(["me.get", "--server", origin], { env, secrets });
    expect(me.exitCode).toBe(0);

    const out = await runLogoutCommand(["--server", origin], { env, secrets });
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("revoked");
    expect(await remoteStore(t.hangarRoot, secrets).read(origin)).toBeUndefined();
    // The revoked token no longer signs in: kept again by hand, Home refuses it.
    await remoteStore(t.hangarRoot, secrets).write({ origin, token: kept?.token as string });
    const after = await runApiCommand(["me.get", "--server", origin], { env, secrets });
    expect(after.exitCode).toBe(50);
  });

  test("plain http to another computer is refused before any request", async () => {
    let calls = 0;
    const out = await runLoginCommand(["--server", "http://192.168.1.20:8740"], {
      env,
      secrets: memorySecrets(),
      fetch: (async () => {
        calls++;
        return new Response("{}");
      }) as unknown as typeof fetch,
    });
    expect(out.exitCode).toBe(55);
    expect(calls).toBe(0);
    expect(out.lines.join("\n")).toContain("--allow-http");
  });

  test("plain http needs no flag only for this computer: localhost or a loopback IP address", async () => {
    const secrets = memorySecrets();
    const tried = async (server: string) => {
      const seen: string[] = [];
      const out = await runLoginCommand(["--server", server], {
        env,
        secrets,
        fetch: (async (input: string | URL | Request) => {
          seen.push(String(input));
          return new Response("{}", { status: 503 });
        }) as unknown as typeof fetch,
      });
      const origin = remoteOriginOf({ server, allowHttp: false, env });
      return { out, seen, origin };
    };
    for (const server of [
      "http://127.0.0.1.example.test:8080",
      "http://127.example.test",
      "http://localhost.example.test",
    ]) {
      const { out, seen, origin } = await tried(server);
      expect(`${server} ${out.exitCode} ${seen.length}`).toBe(`${server} 55 0`);
      expect(out.lines.join("\n")).toContain("is not encrypted");
      expect(origin).toMatchObject({ exitCode: 55 });
      expect("line" in origin ? origin.line : "").toContain("is not encrypted");
    }
    for (const server of [
      "http://127.0.0.1:4200",
      "http://[::1]:4200",
      "http://localhost:4200",
      "http://127.1:4200",
    ]) {
      const { out, seen, origin } = await tried(server);
      expect(out.lines.join("\n")).toContain("did not answer as a Home");
      expect(seen.length).toBeGreaterThan(0);
      expect(origin).toEqual({ origin: new URL(server).origin });
    }
  });

  test("a denied sign-in exits 51 and keeps nothing", async () => {
    const secrets = memorySecrets();
    const origin = new URL(t.server.url).origin;
    let shown = "";
    const login = await runLoginCommand(["--server", origin], {
      env,
      secrets,
      stdout: (text) => {
        shown += text;
      },
      sleep: async () => {
        offset += 6_000;
        const code = /enter this code: ([A-Z]{4}-[A-Z]{4})/.exec(shown)?.[1] as string;
        await openDeviceRequests(t.hangarRoot)
          .decide({ caller: owner, code, choice: "deny" })
          .catch(() => undefined);
      },
    });
    expect(login.exitCode).toBe(51);
    expect(await remoteStore(t.hangarRoot, secrets).read(origin)).toBeUndefined();
  });
});

describe("an answer that is not Home's", () => {
  const FAR = "https://home.example";
  // A token-shaped value built from parts: never a real credential.
  const token = ["chp", "_", "k".repeat(32)].join("");
  const HOME = { [PROTOCOL_HEADER]: PROTOCOL_ID };
  const receipt = (state: string) => ({ receipt: { id: "cmd_01m9d71tf97bs89yc8be9e9zsg", state } });
  const json = (body: unknown, headers: Record<string, string> = {}, status = 200) =>
    Response.json(body, { status, headers });

  test("logout says the token is revoked only when Home said so", async () => {
    const cases: readonly [string, () => Response, boolean][] = [
      ["a page", () => new Response("<html>Sign in</html>"), false],
      ["an empty body", () => new Response(null, { status: 200 }), false],
      ["null", () => json(null), false],
      ["{}", () => json({}), false],
      ["another program's receipt", () => json(receipt("succeeded")), false],
      ["another program's 401", () => new Response("<html>Sign in</html>", { status: 401 }), false],
      ["Home's {}", () => json({}, HOME), false],
      ["Home's null", () => json(null, HOME), false],
      ["not done yet", () => json(receipt("accepted"), HOME), false],
      ["not done", () => json(receipt("failed"), HOME), false],
      ["done", () => json(receipt("succeeded"), HOME), true],
      ["a token Home takes no more", () => json({ error: "no" }, HOME, 401), true],
    ];
    for (const [name, answer, revoked] of cases) {
      const secrets = memorySecrets();
      const store = remoteStore(t.hangarRoot, secrets);
      await store.write({ origin: FAR, token, credentialRef: "crd_1" });
      const out = await runLogoutCommand(["--server", FAR], {
        env,
        secrets,
        fetch: (async () => answer()) as unknown as typeof fetch,
      });
      expect([name, out.lines]).toEqual([
        name,
        [
          revoked
            ? `Signed out of ${FAR}: the token is revoked and deleted from this computer.`
            : `Deleted the token for ${FAR} from this computer. It stays valid until it is revoked in Home or it expires.`,
        ],
      ]);
      expect(await store.read(FAR)).toBeUndefined();
    }
  });

  test("login goes by no answer but Home's, and keeps nothing", async () => {
    const origin = new URL(t.server.url).origin;
    const page = () => new Response("<html>Sign in</html>");
    for (const path of ["/api/v1/auth/device", "/api/v1/auth/device/poll"]) {
      for (const answer of [page, () => json(null), () => json({ state: "pending" })]) {
        const secrets = memorySecrets();
        let waits = 0;
        const out = await runLoginCommand(["--server", origin], {
          env,
          secrets,
          stdout: () => undefined,
          sleep: async () => {
            if (++waits > 1) throw new Error("it asked again");
          },
          fetch: (async (input: string | URL | Request, init?: RequestInit) =>
            new URL(String(input)).pathname === path
              ? answer()
              : fetch(input, init)) as unknown as typeof fetch,
        });
        expect(out).toEqual({
          lines: [
            `login: Home at ${origin} did not answer as a Home. This may not have been done. Check the address.`,
          ],
          exitCode: 54,
        });
        expect(await remoteStore(t.hangarRoot, secrets).read(origin)).toBeUndefined();
      }
    }
  });
});
