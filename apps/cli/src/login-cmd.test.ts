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
import { type Passing, cutProxy } from "./__test__/cut-proxy";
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

/** Home lets few sign-ins wait at once: past ten minutes, the ones left waiting are over. */
const endWaiting = () => {
  offset += 11 * 60_000;
};

/** Sign in to the running Home with a code that its owner allows, and read what was kept. */
async function signIn(secrets: SecretsStore) {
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
  return { origin, shown, kept: await remoteStore(t.hangarRoot, secrets).read(origin) };
}

describe("crewhaus login", () => {
  test("a code round trip keeps the token; api --server uses it; logout revokes it", async () => {
    const secrets = memorySecrets();
    const { origin, shown, kept } = await signIn(secrets);
    expect(shown).toContain(`${origin}/#/device`);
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
      // What something else answers with 503 is no answer of Home's.
      expect(out).toEqual({
        lines: [
          `login: Home at ${new URL(server).origin} did not answer, or its answer broke off.`,
        ],
        exitCode: 52,
      });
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

  /** What logout says when Home revoked the token, did not accept it, or said neither. */
  const SAYS = {
    revoked: (origin: string) =>
      `Signed out of ${origin}: the token is revoked and deleted from this computer.`,
    refused: (origin: string) =>
      `Signed out of ${origin}: Home there does not accept the token, and it is deleted from this computer.`,
    neither: (origin: string) =>
      `Deleted the token for ${origin} from this computer. It stays valid until it is revoked in Home or it expires.`,
  };
  /** Home's own 401, as its versioned API words it. */
  const home401 = (reason: string, headers: Record<string, string> = HOME) =>
    json({ error: { code: "unauthenticated", reason, message: "no" } }, headers, 401);

  test("logout says of the token only what Home said of it", async () => {
    const cases: readonly [string, () => Response, keyof typeof SAYS][] = [
      ["a page", () => new Response("<html>Sign in</html>"), "neither"],
      ["an empty body", () => new Response(null, { status: 200 }), "neither"],
      ["null", () => json(null), "neither"],
      ["{}", () => json({}), "neither"],
      ["another program's receipt", () => json(receipt("succeeded")), "neither"],
      [
        "another program's 401",
        () => new Response("<html>Sign in</html>", { status: 401 }),
        "neither",
      ],
      ["Home's {}", () => json({}, HOME), "neither"],
      ["Home's null", () => json(null, HOME), "neither"],
      ["not done yet", () => json(receipt("accepted"), HOME), "neither"],
      ["not done", () => json(receipt("failed"), HOME), "neither"],
      ["done", () => json(receipt("succeeded"), HOME), "revoked"],
      ["a token Home does not accept", () => home401("credential_unknown"), "refused"],
      ["a request without the token", () => home401("no_credential"), "neither"],
      ["another reason", () => home401("identity_mismatch"), "neither"],
      ["a 401 without a reason", () => json({ error: "no" }, HOME, 401), "neither"],
      ["another program's reason", () => home401("credential_unknown", {}), "neither"],
    ];
    for (const [name, answer, says] of cases) {
      const secrets = memorySecrets();
      const store = remoteStore(t.hangarRoot, secrets);
      await store.write({ origin: FAR, token, credentialRef: "crd_1" });
      const out = await runLogoutCommand(["--server", FAR], {
        env,
        secrets,
        fetch: (async () => answer()) as unknown as typeof fetch,
      });
      expect([name, out]).toEqual([name, { lines: [SAYS[says](FAR)], exitCode: 0 }]);
      expect(await store.read(FAR)).toBeUndefined();
    }
  });

  test("an answer that does not come, or breaks off, deletes the sign-in and says it may stand", async () => {
    const secrets = memorySecrets();
    const { kept } = await signIn(secrets);
    if (kept === undefined) throw new Error("no token was kept");
    const store = remoteStore(t.hangarRoot, secrets);
    for (const how of ["nothing", "half"] as const) {
      const proxy = await cutProxy(new URL(t.server.url).origin, () => how);
      try {
        await store.write({ ...kept, origin: proxy.origin });
        const out = await runLogoutCommand(["--server", proxy.origin], { env, secrets });
        expect([how, out]).toEqual([how, { lines: [SAYS.neither(proxy.origin)], exitCode: 0 }]);
        expect(await store.read(proxy.origin)).toBeUndefined();
        expect(proxy.seen).toHaveLength(1);
      } finally {
        await proxy.stop();
      }
    }
    for (const [code, says] of [
      ["ConnectionRefused", " Home could not be reached, so it stays valid until"],
      [undefined, " It stays valid until"],
    ] as const) {
      await store.write({ origin: FAR, token, credentialRef: "crd_1" });
      const out = await runLogoutCommand(["--server", FAR], {
        env,
        secrets,
        fetch: (async () => {
          throw Object.assign(new Error("no"), code !== undefined ? { code } : {});
        }) as unknown as typeof fetch,
      });
      expect(out.exitCode).toBe(0);
      expect(out.lines).toEqual([
        `Deleted the token for ${FAR} from this computer.${says} it is revoked in Home or it expires.`,
      ]);
      expect(await store.read(FAR)).toBeUndefined();
    }
  }, 20_000);

  test("login whose answer does not come, or breaks off, says so and keeps nothing", async () => {
    const home = new URL(t.server.url).origin;
    const START = "/api/v1/auth/device";
    const MADE =
      "  If it was allowed just now, Home made a token that is not kept here: revoke it there, then run crewhaus login again.";
    for (const [path, more] of [
      ["/api/v1", []],
      [START, []],
      [`${START}/poll`, [MADE]],
    ] as const) {
      for (const how of ["nothing", "half"] as const satisfies readonly Passing[]) {
        endWaiting();
        const proxy = await cutProxy(home, (at) => (at === path ? how : "all"));
        try {
          const secrets = memorySecrets();
          const out = await runLoginCommand(["--server", proxy.origin], {
            env,
            secrets,
            stdout: () => undefined,
            sleep: async () => undefined,
          });
          expect([path, how, out]).toEqual([
            path,
            how,
            {
              lines: [
                `login: Home at ${proxy.origin} did not answer, or its answer broke off.`,
                ...more,
              ],
              exitCode: 52,
            },
          ]);
          expect(proxy.seen.at(-1)?.path).toBe(path);
          expect(await remoteStore(t.hangarRoot, secrets).read(proxy.origin)).toBeUndefined();
        } finally {
          await proxy.stop();
        }
      }
    }
    // A poll that was not sent made no token.
    const out = await runLoginCommand(["--server", home], {
      env,
      secrets: memorySecrets(),
      stdout: () => undefined,
      sleep: async () => undefined,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/poll")) {
          throw Object.assign(new Error("no"), { code: "ConnectionRefused" });
        }
        return fetch(input, init);
      }) as unknown as typeof fetch,
    });
    expect(out).toEqual({ lines: [`login: Home at ${home} could not be reached.`], exitCode: 52 });
  }, 20_000);

  test("what a Home elsewhere answers is printed with its display controls escaped", async () => {
    endWaiting();
    const ESC = "\u001b[2K";
    const origin = new URL(t.server.url).origin;
    let shown = "";
    /** Sign in, with Home's answer to the start of it changed by `start`. */
    const at = (start: (answer: Response) => Promise<Response>) =>
      runLoginCommand(["--server", origin], {
        env,
        secrets: memorySecrets(),
        stdout: (text) => {
          shown += text;
        },
        sleep: async () => undefined,
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const { pathname } = new URL(String(input));
          if (pathname.endsWith("/poll")) return json({ state: "denied" }, HOME);
          const answer = await fetch(input, init);
          return pathname === "/api/v1/auth/device" ? start(answer) : answer;
        }) as unknown as typeof fetch,
      });
    const refused = await at(async () =>
      json({ error: { code: "forbidden", message: `no${ESC}\nSigned in` } }, HOME, 403),
    );
    expect(refused).toEqual({ lines: ["login: no\\u001b[2K\\u000aSigned in"], exitCode: 51 });
    expect(shown).toBe("");
    // The address and the code, which are shown while it waits.
    await at(async (answer) =>
      json(
        {
          ...((await answer.json()) as object),
          userCode: `AAAA-BBBB${ESC}`,
          verificationUrl: `${origin}/#/device${ESC}`,
        },
        HOME,
      ),
    );
    expect(shown.split("\n").slice(0, 2)).toEqual([
      `To sign in, open ${origin}/#/device\\u001b[2K in a browser signed in to that Home,`,
      "and enter this code: AAAA-BBBB\\u001b[2K",
    ]);
  });

  test("a token that never reached Home is not said to have ended", async () => {
    endWaiting();
    const secrets = memorySecrets();
    const { origin, kept } = await signIn(secrets);
    if (kept?.credentialRef === undefined) throw new Error("no token was kept");
    const store = remoteStore(t.hangarRoot, secrets);
    const works = async () =>
      (await runApiCommand(["me.get", "--server", origin], { env, secrets })).exitCode;

    let passed = 0;
    const at = (request: Request) => {
      passed++;
      const { pathname, search } = new URL(request.url);
      return `${origin}${pathname}${search}`;
    };
    /** Home behind a proxy that keeps the credential to itself. */
    const withoutIt = async (request: Request) => {
      const headers = new Headers(request.headers);
      for (const name of ["authorization", "host"]) headers.delete(name);
      const { method } = request;
      return fetch(at(request), { method, headers, body: await request.text() });
    };
    for (const name of [301, 302, 303, 307, 308, "a proxy"]) {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) =>
          typeof name === "number" ? Response.redirect(at(request), name) : withoutIt(request),
      });
      try {
        const address = `http://127.0.0.1:${server.port}`;
        await store.write({ ...kept, origin: address });
        passed = 0;
        const out = await runLogoutCommand(["--server", address], { env, secrets });
        expect([name, passed, out.lines]).toEqual([name, 1, [SAYS.neither(address)]]);
        expect([name, await works()]).toEqual([name, 0]);
      } finally {
        await server.stop(true);
      }
    }

    // Asked directly, Home revokes it; kept again by hand, Home does not accept it.
    for (const says of [SAYS.revoked, SAYS.refused]) {
      await store.write(kept);
      const out = await runLogoutCommand(["--server", origin], { env, secrets });
      expect(out.lines).toEqual([says(origin)]);
    }
  }, 20_000);

  test("login goes by no answer but Home's, and keeps nothing", async () => {
    endWaiting();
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
